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



const MongoDBStore = connectMongoDBSession(session);
const security = getSecurityConfig();
const app = express();
installRequestSecurity(app, security);

// Validate before constructing the database-backed store.
validateSessionSecret(process.env.SESSION_SECRET, security);

const store = new MongoDBStore({
    uri: String(process.env.MONGO_URL),
    collection: "session",
    connectionOptions: { ...DATABASE_TIMEOUTS },
});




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
