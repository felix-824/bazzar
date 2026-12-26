const assert = require('node:assert/strict');
const { beforeEach, test } = require('node:test');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const net = require('node:net');

// Install permanent guards before application imports, including native driver TCP access.
const denyConnection = () => assert.fail('Database connections are forbidden in these tests');
mongoose.set('bufferCommands', false);
mongoose.connect = denyConnection;
mongoose.createConnection = denyConnection;
mongoose.Connection.prototype.openUri = denyConnection;
net.Socket.prototype.connect = denyConnection;

const MemberModel = require('../src/schema/Member.model').default;
const MemberService = require('../src/models/Member.service').default;
const AuthService = require('../src/models/Auth.service').default;
const ProductService = require('../src/models/Product.service').default;
const OrderService = require('../src/models/Order.service').default;
const memberController = require('../src/controllers/member.controller').default;
const adminController = require('../src/controllers/admin.controller').default;
const router = require('../src/router').default;
const routerAdmin = require('../src/router-admin').default;

// No app/server/seed imports or dotenv loading. Guards persist for the whole test process.
beforeEach((t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
});

const MEMBER_ID = '640000000000000000000001';
const OTHER_ID = '640000000000000000000002';
const PASSWORD = 'isolated-regression-password';
const normalSignup = {
  memberNick: 'isolated-customer',
  memberPhone: 'test-phone',
  memberPassword: PASSWORD,
};
const normalProfile = {
  memberNick: 'updated-customer',
  memberPhone: 'updated-phone',
  memberImage: 'uploads/members/isolated.png',
  memberAddress: 'Isolated test address',
  memberDesc: 'Isolated test description',
};
const forbiddenFields = {
  memberType: 'ADMIN',
  memberStatus: 'BLOCK',
  memberPoints: 100,
  memberPassword: 'unhashed-replacement',
  authVersion: 999,
  _id: OTHER_ID,
  id: OTHER_ID,
  memberId: OTHER_ID,
  __v: 100,
  createdAt: '2000-01-01T00:00:00.000Z',
  updatedAt: '2000-01-01T00:00:00.000Z',
  $set: { memberType: 'ADMIN', memberPoints: 100 },
  $inc: { memberPoints: 100 },
  $unset: { memberPassword: 1 },
  $rename: { memberDesc: 'memberType' },
  $setOnInsert: { memberType: 'ADMIN' },
  'memberType.value': 'ADMIN',
  'memberAddress.$set': { memberPoints: 100 },
  ...JSON.parse('{"__proto__":{"memberType":"ADMIN"},"constructor":{"prototype":{"memberType":"ADMIN"}}}'),
};

function fixture(overrides = {}) {
  return {
    _id: MEMBER_ID,
    memberNick: normalSignup.memberNick,
    memberPhone: normalSignup.memberPhone,
    memberType: 'USER',
    memberStatus: 'ACTIVE',
    memberPoints: 0,
    ...overrides,
  };
}

function response() {
  return {
    locals: {},
    cookies: [],
    cookie(...args) { this.cookies.push(args); return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
    redirect(location) { this.location = location; return this; },
  };
}

function mockCreate(t) {
  return t.mock.method(MemberModel, 'create', async (data) => ({
    toObject: () => fixture(data),
  }));
}

function mockUpdate(t, existing = fixture()) {
  return t.mock.method(MemberModel, 'findOneAndUpdate', (filter, update, options) => {
    assert.equal(String(filter._id), MEMBER_ID);
    assert.deepEqual(Object.keys(filter), ['_id']);
    assert.deepEqual(options, { returnDocument: 'after', runValidators: true });
    return {
      select(projection) {
        assert.equal(projection, '-memberPassword -authVersion');
        return { exec: async () => ({ ...existing, ...update.$set }) };
      },
    };
  });
}

function mockLogin(t, member, passwordHash) {
  t.mock.method(MemberModel, 'findOne', (filter) => {
    assert.equal(filter.memberNick, normalSignup.memberNick);
    assert.deepEqual(filter.memberStatus, { $ne: 'DELETE' });
    return { exec: async () => ({ ...member, memberPassword: passwordHash }) };
  });
  t.mock.method(MemberModel, 'findById', (id, projection) => {
    assert.equal(String(id), MEMBER_ID);
    assert.equal(projection, undefined);
    return { select() { return this; }, read() { return this; }, readConcern() { return this; }, maxTimeMS() { return this; }, lean: () => ({ exec: async () => ({ ...member }) }) };
  });
}

test('database and driver TCP connections remain blocked after application imports', () => {
  const uri = 'mongodb://127.0.0.1:1/blocked_regression_test';
  for (const connect of [
    () => mongoose.connect(uri),
    () => mongoose.createConnection(uri),
    () => mongoose.connection.openUri(uri),
    () => net.createConnection({ host: '127.0.0.1', port: 1 }),
  ]) {
    assert.throws(connect, /Database connections are forbidden/);
  }
  assert.equal(mongoose.connection.readyState, 0);
});

test('normal signup hashes the password and forces USER / ACTIVE / zero points', async (t) => {
  const create = mockCreate(t);
  const input = Object.freeze({ ...normalSignup });
  const member = await new MemberService().signup(input);
  const saved = create.mock.calls[0].arguments[0];

  assert.deepEqual(Object.keys(saved).sort(), [
    'memberNick', 'memberPhone', 'memberPassword', 'memberType', 'memberStatus', 'memberPoints', 'authVersion',
  ].sort());
  assert.equal(saved.memberType, 'USER');
  assert.equal(saved.memberStatus, 'ACTIVE');
  assert.equal(saved.memberPoints, 0);
  assert.notEqual(saved.memberPassword, PASSWORD);
  assert.equal(await bcrypt.compare(PASSWORD, saved.memberPassword), true);
  assert.equal(input.memberPassword, PASSWORD);
  assert.equal(Object.hasOwn(member, 'memberPassword'), false);
});

test('signup drops unauthorized fields even when called directly, preserving optional profile data', async (t) => {
  const create = mockCreate(t);
  const input = Object.freeze({ ...normalSignup, ...normalProfile, ...forbiddenFields, memberPassword: PASSWORD });
  const member = await new MemberService().signup(input);
  const saved = create.mock.calls[0].arguments[0];
  const { memberPassword, ...withoutPassword } = saved;

  assert.deepEqual(withoutPassword, {
    ...normalProfile, memberType: 'USER', memberStatus: 'ACTIVE', memberPoints: 0, authVersion: 0,
  });
  assert.equal(await bcrypt.compare(PASSWORD, memberPassword), true);
  assert.equal(member.memberType, 'USER');
  assert.equal(member.memberPoints, 0);
  assert.equal(Object.hasOwn(member, 'memberPassword'), false);
});

test('normal partial profile update only writes allowlisted fields via $set', async (t) => {
  const update = mockUpdate(t);
  const input = Object.freeze({ ...normalProfile });
  const member = await new MemberService().updateMember(fixture(), input);

  assert.deepEqual(update.mock.calls[0].arguments[1], { $set: normalProfile });
  assert.equal(member.memberImage, normalProfile.memberImage);
  assert.equal(member.memberPoints, 0);
  assert.equal(member.memberType, 'USER');
});

test('partial profile update does not erase omitted fields and permits clearing optional text', async (t) => {
  const update = mockUpdate(t, fixture(normalProfile));
  const member = await new MemberService().updateMember(fixture(), { memberDesc: '', memberAddress: undefined });

  assert.deepEqual(update.mock.calls[0].arguments[1], { $set: { memberDesc: '' } });
  assert.equal(member.memberAddress, normalProfile.memberAddress);
  assert.equal(member.memberDesc, '');
});

for (const [field, value] of Object.entries(forbiddenFields)) {
  test(`profile update ignores unauthorized field: ${field}`, async (t) => {
    const update = mockUpdate(t);
    const member = await new MemberService().updateMember(fixture(), {
      memberDesc: 'Allowed edit', [field]: value,
    });

    assert.deepEqual(update.mock.calls[0].arguments[1], { $set: { memberDesc: 'Allowed edit' } });
    assert.equal(member.memberType, 'USER');
    assert.equal(member.memberStatus, 'ACTIVE');
    assert.equal(member.memberPoints, 0);
    assert.equal(member._id, MEMBER_ID);
  });
}

for (const [name, input] of [
  ['empty payload', {}],
  ['protected-only payload', forbiddenFields],
  ['inherited field', Object.create({ memberDesc: 'Inherited edit' })],
]) {
  test(`profile update rejects ${name} with 400 and no database write`, async (t) => {
    const update = t.mock.method(MemberModel, 'findOneAndUpdate', () => assert.fail('Unexpected write'));
    await assert.rejects(new MemberService().updateMember(fixture(), input), { code: 400 });
    assert.equal(update.mock.callCount(), 0);
  });
}

for (const [name, input] of [
  ['null input', null],
  ['array input', []],
  ['nested operator value', { memberDesc: { $set: 'nested operator' } }],
  ['array image value', { memberImage: ['bad.png'] }],
]) {
  test(`profile update rejects ${name} before database access`, async (t) => {
    const update = t.mock.method(MemberModel, 'findOneAndUpdate', () => assert.fail('Unexpected write'));
    await assert.rejects(new MemberService().updateMember(fixture(), input), { code: 400 });
    assert.equal(update.mock.callCount(), 0);
  });
}

for (const [name, input] of [
  ['null input', null],
  ['missing required fields', {}],
  ['object password', { ...normalSignup, memberPassword: { $ne: null } }],
  ['array nickname', { ...normalSignup, memberNick: ['bad'] }],
]) {
  test(`signup rejects ${name} before database access`, async (t) => {
    const create = t.mock.method(MemberModel, 'create', () => assert.fail('Unexpected write'));
    await assert.rejects(new MemberService().signup(input), { code: 400 });
    assert.equal(create.mock.callCount(), 0);
  });
}

for (const field of ['memberNick', 'memberPhone', 'memberPassword']) {
  test(`signup rejects empty ${field} with the existing safe 400 response`, async (t) => {
    const create = t.mock.method(MemberModel, 'create', () => assert.fail('Unexpected write'));
    const res = response();
    await memberController.signup({ body: { ...normalSignup, [field]: '' } }, res);

    assert.equal(res.statusCode, 400);
    assert.deepEqual(JSON.parse(JSON.stringify(res.body)), { code: 400, message: 'Create is failed!' });
    assert.equal(create.mock.callCount(), 0);
  });
}

for (const field of ['memberNick', 'memberPhone']) {
  test(`real Mongoose validation rejects empty profile ${field} with 400 before a collection write`, async (t) => {
    const collectionWrite = t.mock.method(MemberModel.collection, 'findOneAndUpdate', () => assert.fail('Unexpected write'));
    const res = response();
    await memberController.updateMember({ member: fixture(), body: { [field]: '' } }, res);

    assert.equal(res.statusCode, 400);
    assert.deepEqual(JSON.parse(JSON.stringify(res.body)), { code: 400, message: 'Update is failed!' });
    assert.equal(collectionWrite.mock.callCount(), 0);
  });
}

for (const operation of ['signup', 'updateMember']) {
  for (const validationError of [true, false]) {
    test(`${operation} hides database details and returns ${validationError ? 400 : 500} for ${validationError ? 'validation' : 'unexpected'} errors`, async (t) => {
      const error = validationError
        ? new mongoose.Error.ValidationError()
        : new Error('Internal database detail that must not reach the client');
      if (validationError) {
        error.addError('memberNick', new mongoose.Error.ValidatorError({
          path: 'memberNick', value: 'private-test-value', message: 'Internal validator detail',
        }));
      }
      const databaseOperation = operation === 'signup'
        ? t.mock.method(MemberModel, 'create', async () => { throw error; })
        : t.mock.method(MemberModel, 'findOneAndUpdate', (filter, update, options) => {
          assert.equal(options.runValidators, true);
          return {
            select(projection) {
              assert.equal(projection, '-memberPassword -authVersion');
              return { exec: async () => { throw error; } };
            },
          };
        });
      const res = response();
      await memberController[operation]({
        member: fixture(), body: operation === 'signup' ? normalSignup : { memberDesc: 'Allowed edit' },
      }, res);

      const expected = validationError
        ? { code: 400, message: operation === 'signup' ? 'Create is failed!' : 'Update is failed!' }
        : operation === 'signup'
          ? { code: 500, message: 'Something went wrong!' }
          : { code: 500, Message: 'Something went wrong!' };
      assert.equal(res.statusCode, expected.code);
      assert.deepEqual(JSON.parse(JSON.stringify(res.body)), expected);
      assert.equal(databaseOperation.mock.callCount(), 1);
    });
  }
}

test('signup preserves the existing duplicate-key 400 response without leaking index details', async (t) => {
  const error = Object.assign(new Error('Internal duplicate index detail'), { code: 11000 });
  t.mock.method(MemberModel, 'create', async () => { throw error; });
  const res = response();
  await memberController.signup({ body: normalSignup }, res);

  assert.equal(res.statusCode, 400);
  assert.deepEqual(JSON.parse(JSON.stringify(res.body)), {
    code: 400, message: 'You are inserting already used nick or phone!',
  });
});

test('signup controller keeps upload metadata, ignores body image paths and never mutates req.body', async (t) => {
  const create = mockCreate(t);
  const token = t.mock.method(AuthService.prototype, 'createToken', async (member) => {
    assert.equal(member.memberType, 'USER');
    assert.equal(member.memberPoints, 0);
    assert.equal(Object.hasOwn(member, 'memberPassword'), false);
    return 'isolated-test-token';
  });
  const body = Object.freeze({
    ...normalSignup, ...forbiddenFields, memberPassword: PASSWORD,
    memberImage: 'uploads/products/forged.png',
  });
  const res = response();
  await memberController.signup({ body, file: { path: 'uploads\\members\\isolated.png' } }, res);

  assert.equal(res.statusCode, 201);
  assert.equal(create.mock.calls[0].arguments[0].memberImage, 'uploads/members/isolated.png');
  assert.equal(res.body.member.memberType, 'USER');
  assert.equal(token.mock.callCount(), 1);
  assert.equal(res.cookies[0][0], 'accessToken');
  assert.equal(res.cookies[0][2].httpOnly, true);
  assert.equal(body.memberPassword, PASSWORD);
  assert.equal(body.memberImage, 'uploads/products/forged.png');
});

test('signup controller without an upload ignores a forged body image path', async (t) => {
  const create = mockCreate(t);
  t.mock.method(AuthService.prototype, 'createToken', async () => 'isolated-test-token');
  const res = response();
  await memberController.signup({ body: { ...normalSignup, memberImage: 'forged.png' } }, res);

  assert.equal(res.statusCode, 201);
  assert.equal(Object.hasOwn(create.mock.calls[0].arguments[0], 'memberImage'), false);
});

test('profile controller preserves authenticated ownership and uploaded image, dropping forbidden fields', async (t) => {
  const update = mockUpdate(t);
  const body = Object.freeze({ ...normalProfile, ...forbiddenFields });
  const res = response();
  await memberController.updateMember({
    member: fixture(), body, file: { path: 'uploads\\members\\uploaded.png' },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(update.mock.calls[0].arguments[1], {
    $set: { ...normalProfile, memberImage: 'uploads/members/uploaded.png' },
  });
  assert.equal(res.body.memberType, 'USER');
  assert.equal(res.body.memberPoints, 0);
  assert.equal(body.memberImage, normalProfile.memberImage);
});

test('profile controller without a new upload preserves the existing image', async (t) => {
  const update = mockUpdate(t, fixture({ memberImage: normalProfile.memberImage }));
  const res = response();
  await memberController.updateMember({
    member: fixture(), body: { memberDesc: 'Updated', memberImage: 'forged.png' },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(update.mock.calls[0].arguments[1], { $set: { memberDesc: 'Updated' } });
  assert.equal(res.body.memberImage, normalProfile.memberImage);
});

test('profile controller accepts an image-only upload without changing other fields', async (t) => {
  const update = mockUpdate(t);
  const res = response();
  await memberController.updateMember({
    member: fixture(), body: {}, file: { path: 'uploads\\members\\image-only.png' },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(update.mock.calls[0].arguments[1], {
    $set: { memberImage: 'uploads/members/image-only.png' },
  });
  assert.equal(res.body.memberNick, normalSignup.memberNick);
});

test('an existing administrator can edit their profile without role, status or points changes', async (t) => {
  const admin = fixture({ memberType: 'ADMIN', memberPoints: 20 });
  const update = mockUpdate(t, admin);
  const res = response();
  await memberController.updateMember({
    member: admin,
    body: { memberDesc: 'Admin profile edit', memberType: 'USER', memberStatus: 'DELETE', memberPoints: 0 },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(update.mock.calls[0].arguments[1], { $set: { memberDesc: 'Admin profile edit' } });
  assert.equal(res.body.memberType, 'ADMIN');
  assert.equal(res.body.memberStatus, 'ACTIVE');
  assert.equal(res.body.memberPoints, 20);
});

test('profile controller rejects protected-only requests with 400 and no database write', async (t) => {
  const update = t.mock.method(MemberModel, 'findOneAndUpdate', () => assert.fail('Unexpected write'));
  const res = response();
  await memberController.updateMember({ member: fixture(), body: forbiddenFields }, res);

  assert.equal(res.statusCode, 400);
  assert.equal(update.mock.callCount(), 0);
});

test('customer login retains bcrypt checking, password exclusion and the authentication cookie', async (t) => {
  mockLogin(t, fixture(), await bcrypt.hash(PASSWORD, 4));
  t.mock.method(AuthService.prototype, 'createToken', async (member) => {
    assert.equal(Object.hasOwn(member, 'memberPassword'), false);
    return 'isolated-test-token';
  });
  const res = response();
  await memberController.login({ body: normalSignup }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.member.memberType, 'USER');
  assert.equal(res.cookies[0][0], 'accessToken');
  assert.equal(res.cookies[0][2].httpOnly, true);

  await assert.rejects(new MemberService().login({ ...normalSignup, memberPassword: 'wrong' }), { code: 401 });
});

test('existing administrator login and session authorization still work with mocked records', async (t) => {
  const admin = fixture({ memberType: 'ADMIN' });
  mockLogin(t, admin, await bcrypt.hash(PASSWORD, 4));
  let saved = false;
  let regenerated = false;
  const req = { body: normalSignup, session: {
    regenerate(callback) { regenerated = true; callback(); },
    save(callback) { saved = true; callback(); },
  } };
  const res = response();

  await adminController.processLogin(req, res);
  assert.equal(saved, true);
  assert.equal(regenerated, true);
  assert.equal(res.location, '/admin');
  assert.equal(req.session.member.memberType, 'ADMIN');
  assert.equal(Object.hasOwn(req.session.member, 'memberPassword'), false);
  let authorized = false;
  await adminController.verifyAdminSession(req, response(), () => { authorized = true; });
  assert.equal(authorized, true);
});

test('ordinary customers remain unable to log into the admin panel or pass its guard', async (t) => {
  mockLogin(t, fixture(), await bcrypt.hash(PASSWORD, 4));
  let saves = 0;
  let regenerations = 0;
  const req = { body: normalSignup, session: {
    regenerate(callback) { regenerations++; callback(); },
    save(callback) { saves++; callback(); },
    destroy(callback) { callback(); },
  } };
  const res = response();
  await adminController.processLogin(req, res);
  assert.equal(res.location, '/admin/login');
  assert.equal(req.session.member, undefined);
  assert.equal(saves, 0);
  assert.equal(regenerations, 0);
  const guardRes = response();
  let nextCalls = 0;
  await adminController.verifyAdminSession({ session: { member: fixture() } }, guardRes, () => { nextCalls++; });
  assert.equal(nextCalls, 0);
  assert.equal(guardRes.location, '/admin/login');
});

test('signup and profile routes retain upload middleware and profile authentication order', () => {
  const signup = router.stack.find((layer) => layer.route?.path === '/member/signup').route;
  const update = router.stack.find((layer) => layer.route?.path === '/member/update').route;
  assert.equal(signup.methods.post, true);
  assert.equal(signup.stack.length, 2);
  assert.equal(signup.stack[0].handle.name, 'secureImageUpload');
  assert.equal(signup.stack[1].handle, memberController.signup);
  assert.equal(update.methods.post, true);
  assert.equal(update.stack.length, 3);
  assert.equal(update.stack[0].handle, memberController.verifyAuth);
  assert.equal(update.stack[1].handle.name, 'secureImageUpload');
  assert.equal(update.stack[2].handle, memberController.updateMember);
});

test('profile authentication rejects missing credentials before upload or update', async () => {
  const res = response();
  let nextCalls = 0;
  await memberController.verifyAuth({ cookies: {} }, res, () => { nextCalls++; });
  assert.equal(nextCalls, 0);
  assert.equal(res.statusCode, 401);
});

test('administrator product and order mutations retain guards and service delegation', async (t) => {
  t.mock.method(MemberModel, 'findById', (id, projection) => {
    assert.equal(String(id), MEMBER_ID);
    assert.equal(projection, undefined);
    return { select() { return this; }, read() { return this; }, readConcern() { return this; }, maxTimeMS() { return this; }, lean: () => ({ exec: async () => fixture({ memberType: 'ADMIN' }) }) };
  });
  const create = t.mock.method(ProductService.prototype, 'createProduct', async () => ({}));
  const update = t.mock.method(ProductService.prototype, 'updateProduct', async () => ({}));
  const order = t.mock.method(OrderService.prototype, 'updateOrderByAdmin', async () => ({}));
  const cases = [
    ['/product/create', { body: { productName: 'Isolated product' }, files: [{ path: 'uploads\\products\\test.png' }] }, '/admin/product/all'],
    ['/product/update/:id', { params: { id: OTHER_ID }, body: { productName: 'Updated product' } }, '/admin/product/all'],
    ['/product/delete/:id', { params: { id: OTHER_ID } }, '/admin/product/all'],
    ['/order/update/:id', { params: { id: OTHER_ID }, body: { orderStatus: 'PROCESS' } }, '/admin/order/all'],
  ];

  for (const [path, input, redirect] of cases) {
    const route = routerAdmin.stack.find((layer) => layer.route?.path === path).route;
    assert.equal(route.methods.post, true);
    assert.equal(route.stack[0].handle, adminController.verifyAdminSession);
    const req = { ...input, session: { member: fixture({ memberType: 'ADMIN' }) } };
    let authorized = false;
    await route.stack[0].handle(req, response(), () => { authorized = true; });
    assert.equal(authorized, true);
    const res = response();
    await route.stack.at(-1).handle(req, res);
    assert.equal(res.location, redirect);
  }

  assert.deepEqual(create.mock.calls[0].arguments[0], {
    productName: 'Isolated product', productImages: ['uploads/products/test.png'],
  });
  assert.deepEqual(update.mock.calls[0].arguments, [OTHER_ID, { productName: 'Updated product' }, undefined]);
  assert.deepEqual(update.mock.calls[1].arguments, [OTHER_ID, { productStatus: 'DELETE' }]);
  assert.deepEqual(order.mock.calls[0].arguments, [OTHER_ID, { orderStatus: 'PROCESS' }]);
});
