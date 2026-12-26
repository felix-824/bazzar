const assert = require('node:assert/strict');
const { test } = require('node:test');
const { performance } = require('node:perf_hooks');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const net = require('node:net');
const { wireFixture } = require('./mongo-wire.fixture.cjs');
// Allow only this process's explicit loopback fixtures. No env files/app/server imports.
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function(...args) {
  const option = Array.isArray(args[0]) ? args[0][0] : args[0];
  assert.equal(typeof option, 'object'); assert.equal(option.host, '127.0.0.1');
  return connect.apply(this, args);
};
mongoose.set('autoCreate', false); mongoose.set('autoIndex', false); mongoose.set('bufferCommands', false);
process.env.SECRET_TOKEN = crypto.randomBytes(32).toString('hex');
const { DATABASE_TIMEOUTS, AUTH_DEADLINE_MS, authDeadline, createAuthDeadlineRunner } = require('../src/libs/auth-deadline');
const { default: Store, initializeRevocationStore } = require('../src/models/TokenRevocation.service');
const MemberService = require('../src/models/Member.service').default;
const Auth = require('../src/models/Auth.service').default;
const controller = require('../src/controllers/member.controller').default;
const id = '640000000000000000000001';
const identity = () => ({ _id: id, jti: crypto.randomBytes(32).toString('hex'), av: 0, exp: Math.floor(Date.now()/1000)+3600 });
const member = () => ({ _id: new mongoose.Types.ObjectId(id), memberType: 'USER', memberStatus: 'ACTIVE', authVersion: 0 });
const deferred = () => { let resolve, reject; const promise = new Promise((yes,no) => { resolve=yes; reject=no; }); return {promise,resolve,reject}; };
const turn = () => new Promise(resolve => setImmediate(resolve));
function commandCompleted() {
  const client=mongoose.connection.getClient();
  return new Promise((resolve,reject)=>{
    const done=()=>{clearTimeout(timer);resolve();};
    const timer=setTimeout(()=>{client.off('commandSucceeded',done);reject(new Error('Command completion synchronization timeout'));},3000);
    client.once('commandSucceeded',done);
  });
}
function normal(command) { command.rows(command.document.find === 'members' ? [member()] : []); }
async function connected(handler, action, options = {}) {
  const fixture = await wireFixture(handler);
  try {
    await mongoose.connect(fixture.uri, { ...DATABASE_TIMEOUTS, directConnection: true, heartbeatFrequencyMS: 500, monitorCommands: true, autoCreate: false, autoIndex: false, bufferCommands: false, ...options });
    await initializeRevocationStore(undefined, false);
    await action(fixture);
  } finally {
    await mongoose.connection.close(true);
    // Mongoose 6.2 retains its force-closed marker across openUri(). Reset it
    // through the public close(false) API while disconnected, before the next fixture.
    await mongoose.connection.close(false);
    await fixture.close();
  }
}
function shortDeadline(t, ms = 1500, maxPending = 64) {
  const runner = createAuthDeadlineRunner(ms, maxPending);
  for (const key of ['run','database','check']) t.mock.method(authDeadline,key,runner[key]);
  return runner;
}
function response() { return { responses: 0, cookies: [], status(code) { this.code=code; return this; }, cookie(...args) { this.cookies.push(args); }, json(value) { this.responses++; this.body=value; return this; } }; }
async function readyAfterRecovery() {
  if(mongoose.connection.readyState!==1) await new Promise((resolve,reject)=>{
    const connected=()=>{clearTimeout(timer);resolve();};
    const timer=setTimeout(()=>{mongoose.connection.off('connected',connected);reject(new Error('Recovery synchronization timeout'));},3000);
    mongoose.connection.once('connected',connected);
  });
}

test('supported driver configuration has finite stage limits, no retries and a 15s overall budget', () => {
  assert.deepEqual(DATABASE_TIMEOUTS,{connectTimeoutMS:5000,serverSelectionTimeoutMS:5000,socketTimeoutMS:10000,waitQueueTimeoutMS:5000,retryReads:false,retryWrites:false});
  assert.equal(AUTH_DEADLINE_MS,15000); assert.equal('timeoutMS' in DATABASE_TIMEOUTS,false); assert.equal('signal' in DATABASE_TIMEOUTS,false);
});

test('original wire reproducer: stopped established sockets reject all three operations and recover', {timeout:25000}, async () => {
  await connected(() => {}, async fixture => {
    const started = performance.now();
    const operations = [new Store().isRevoked(identity()),new MemberService().getActiveMember(id),new Store().revoke(identity())];
    const settled = Promise.allSettled(operations);
    await fixture.waitFor(() => fixture.commands.length===3);
    for (const {document} of fixture.commands) {
      assert.equal(document.maxTimeMS,5000);
      if (document.update) assert.deepEqual(document.writeConcern,{w:'majority',wtimeout:5000});
    }
    const results=await settled, elapsed=Math.round(performance.now()-started);
    assert.ok(results.every(result=>result.status==='rejected'));
    assert.ok(elapsed>=9000 && elapsed<14500,'Driver must close nonresponsive sockets before the overall deadline');
    assert.equal(authDeadline.pending(),0);
    fixture.handler=normal;
    assert.equal(await new Store().isRevoked(identity()),false);
    assert.equal((await new MemberService().getActiveMember(id)).memberStatus,'ACTIVE');
    process.stdout.write(JSON.stringify({wireTest:'original_reproducer',elapsedMS:elapsed,outcomes:results.map(result=>result.reason.name),recovery:true})+'\n');
  });
});

test('pool exhaustion times out checkout while the held operation retains its admission slot', {timeout:15000}, async () => {
  await connected(() => {}, async fixture => {
    const first=new Store().isRevoked(identity());
    const held=await fixture.waitFor(command=>command.document.find==='jwt_revocations');
    const started=performance.now();
    await assert.rejects(new Store().isRevoked(identity()),error=>error.name==='MongoWaitQueueTimeoutError');
    const elapsed=Math.round(performance.now()-started);
    assert.ok(elapsed>=4500 && elapsed<8500); assert.equal(authDeadline.pending(),1);
    held.rows([]); assert.equal(await first,false); assert.equal(authDeadline.pending(),0);
    fixture.handler=normal; await readyAfterRecovery(); assert.equal(await new Store().isRevoked(identity()),false);
    process.stdout.write(JSON.stringify({wireTest:'pool_exhaustion',elapsedMS:elapsed,recovery:true})+'\n');
  },{maxPoolSize:1});
});

test('test shutdown force-closes an already timed-out socket after all operations drain', {timeout:18000}, async () => {
  await connected(normal,async fixture=>{
    fixture.handler=()=>{};
    await assert.rejects(new Store().isRevoked(identity()),error=>error.name==='MongoNetworkTimeoutError');
    const used=await fixture.waitFor(command=>command.document.find==='jwt_revocations');
    await fixture.waitClosed(used.socket);
    assert.equal(authDeadline.pending(),0);
    const started=performance.now();
    let timer;
    try {
      await Promise.race([mongoose.connection.close(true),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Force-close callback missing')),2000);})]);
    } finally {clearTimeout(timer);}
    assert.equal(mongoose.connection.readyState,0);
    process.stdout.write(JSON.stringify({wireTest:'idle_socket_shutdown',closeElapsedMS:Math.round(performance.now()-started),pending:authDeadline.pending()})+'\n');
  });
});

test('nonresponsive initial handshake has bounded connection/server selection failure', {timeout:12000}, async () => {
  const fixture=await wireFixture(() => {}); fixture.hello=false;
  const started=performance.now();
  try {
    await assert.rejects(mongoose.connect(fixture.uri,{...DATABASE_TIMEOUTS,directConnection:true,autoCreate:false,autoIndex:false}),error=>error.name==='MongooseServerSelectionError');
    const elapsed=Math.round(performance.now()-started);
    assert.ok(elapsed>=4500 && elapsed<8500);
    process.stdout.write(JSON.stringify({wireTest:'connection_server_selection',elapsedMS:elapsed})+'\n');
  } finally { await mongoose.disconnect(); await fixture.close(); }
});

test('shared logout deadline, ambiguous late write and exactly one safe response', {timeout:12000}, async t => {
  await connected(normal, async fixture => {
    const token=await new Auth().createToken(member()), runner=shortDeadline(t);
    fixture.handler=command=> { if (command.document.find) normal(command); };
    const res=response(), started=performance.now();
    const logout=controller.logout({cookies:{accessToken:token}},res);
    const write=await fixture.waitFor(command=>Boolean(command.document.update));
    assert.equal(runner.pending(),1);
    await logout;
    assert.equal(res.code,500); assert.deepEqual(res.body,{code:500,Message:'Something went wrong!'});
    assert.equal(res.responses,1); assert.equal(res.cookies[0][2].maxAge,0); assert.equal(runner.pending(),1);
    const elapsed=Math.round(performance.now()-started);
    // A timed-out write may have applied. Late success must not start confirmation or send success.
    const completed=commandCompleted();
    write.reply({ok:1,n:1,nModified:0});
    await completed;
    await turn(); assert.equal(res.responses,1); assert.equal(res.code,500);assert.equal(runner.pending(),0);
    assert.equal(fixture.commands.filter(command=>command.document.update).length,1);
    assert.equal(fixture.commands.length,2,'No confirmation read or retry is allowed after expiry');
    process.stdout.write(JSON.stringify({wireTest:'overall_logout_deadline',elapsedMS:elapsed,lateWriteResponses:res.responses,pendingAfterLateCompletion:runner.pending()})+'\n');
  });
});

test('protected deadline prevents late member assignment and middleware continuation', {timeout:10000}, async t => {
  await connected(normal, async fixture => {
    const token=await new Auth().createToken(member()), runner=shortDeadline(t);
    fixture.handler=command=> { if (command.document.find!=='members') normal(command); };
    const req={cookies:{accessToken:token}},res=response();let next=0;
    const protectedRequest=controller.verifyAuth(req,res,()=>{next++;});
    const held=await fixture.waitFor(command=>command.document.find==='members');
    await protectedRequest; assert.equal(res.code,500); assert.equal(next,0); assert.equal(req.member,undefined); assert.equal(runner.pending(),1);
    const completed=commandCompleted();
    held.rows([member()]);await completed;await turn();
    assert.equal(runner.pending(),0);
    assert.equal(next,0);assert.equal(req.member,undefined);assert.equal(res.responses,1);
    fixture.handler=normal;
    const accepted=response();let authorized=0;
    await controller.verifyAuth({cookies:{accessToken:token}},accepted,()=>{authorized++;});assert.equal(authorized,1);
  });
});

test('deadline keeps admission until late rejection and bounds subsequent work without unhandled rejections', async () => {
  const runner=createAuthDeadlineRunner(60,1), late=deferred();
  await assert.rejects(runner.database(()=>late.promise),{name:'Error',message:'Authentication unavailable'});
  assert.equal(runner.pending(),1);let issued=0;
  await assert.rejects(runner.database(async()=>{issued++;}),{message:'Authentication unavailable'});
  assert.equal(issued,0);late.reject(new Error('Late driver failure'));await turn();
  assert.equal(await runner.database(async()=>42),42);assert.equal(runner.pending(),0);
});

test('sequential database steps share one monotonic budget and cannot start another step after expiry', async () => {
  let now=0,writes=0,continuations=0;
  const runner=createAuthDeadlineRunner(15000,2,()=>now);
  await assert.rejects(runner.run(async()=>{
    await runner.database(async()=>{now+=8000;});
    await runner.database(async()=>{writes++;now+=8000;});
    continuations++;
    await runner.database(async()=>{writes++;});
  }),{message:'Authentication unavailable'});
  assert.equal(writes,1);assert.equal(continuations,0);assert.equal(runner.pending(),0);
});
