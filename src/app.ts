import express from "express";
import router from "./router";
import session from "express-session";
import connectMongoDBSession from "connect-mongodb-session";
import { T } from "./libs/types/common";
import cookieParser from "cookie-parser";
import routerAdmin from "./router-admin";
import path from "path";
import { getSecurityConfig, installRequestSecurity, secureSession, validateSessionSecret } from './libs/security';
import { serveUploadedImages } from './libs/utils/uploader';
import { DATABASE_TIMEOUTS } from './libs/auth-deadline';
import mongoose from 'mongoose';
import { installHealth } from './libs/health';
import { revocationStoreReady } from './models/TokenRevocation.service';
import { orderStoreReady } from './models/Order.service';



const MongoDBStore = connectMongoDBSession(session);
const security = getSecurityConfig();
const app = express();
installRequestSecurity(app, security);

// Validate before constructing the database-backed store.
validateSessionSecret(process.env.SESSION_SECRET, security);

let sessionConnected = false;
let sessionResolve: () => void, sessionReject: (error: Error) => void;
export const sessionStoreReady = new Promise<void>((resolve, reject) => { sessionResolve = resolve; sessionReject = reject; });
void sessionStoreReady.catch(() => undefined);
const sessionTimer = setTimeout(() => sessionReject(new Error('Session initialization unavailable')), 20000);
const store = new MongoDBStore({
    uri: String(process.env.MONGO_URL),
    collection: process.env.SESSION_COLLECTION || 'session',
    connectionOptions: { ...DATABASE_TIMEOUTS },
}, error => {
    clearTimeout(sessionTimer);
    if (error) sessionReject(new Error('Session initialization unavailable'));
    else { sessionConnected = true; sessionResolve(); }
});
store.on('error', () => console.error('Session store operation unavailable'));
app.locals.startupReady = false;
installHealth(app, async () => {
    if (!app.locals.startupReady || !sessionConnected || !revocationStoreReady() || !orderStoreReady()) return false;
    await Promise.all([
        mongoose.connection.db.command({ ping: 1, maxTimeMS: 1000 }),
        store.client.db().command({ ping: 1, maxTimeMS: 1000 }),
    ]);
    return true;
});
export { store as sessionStore };




app.set("view engine", "ejs");

app.set(
    "views",
    path.join(__dirname, "views")
);



app.use(
    express.static(
        path.join(__dirname, "public")
    )
);



app.use(express.json());



app.use(
    express.urlencoded({
        extended: true,
    })
);


app.use(cookieParser());


app.use(
    secureSession(store, process.env.SESSION_SECRET, security)
);




 
app.use(
    function(req, res, next) {

        const sessionInstance =
            req.session as T;

        res.locals.member =
            sessionInstance.member;

        next();
    }
);


app.use(
    "/uploads",
    serveUploadedImages()
);


// ============================================
// 9. ROUTERS
// ============================================

app.use(
    "/admin",
    routerAdmin
);

app.use(
    "/",
    router
);

export default app;
