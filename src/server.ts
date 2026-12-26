import dotenv from "dotenv";
dotenv.config();

import mongoose from "mongoose";
import app from "./app";
import { initializeRevocationStore } from './models/TokenRevocation.service';
import { DATABASE_TIMEOUTS } from './libs/auth-deadline';

mongoose
  .connect(process.env.MONGO_URL as string, { ...DATABASE_TIMEOUTS, bufferCommands: false })
  .then(async () => {
    await initializeRevocationStore();
    console.log("MongoDb connection succeed");
    const PORT = process.env.PORT ?? 3001;

    const host = process.env.NODE_ENV === 'production' ? '127.0.0.1' : '0.0.0.0';
    app.listen(Number(PORT), host, () => {
    console.log(`Bazzar server is running on port ${PORT}`);
  });
})
.catch(() => {
    console.error('Database or token revocation initialization failed');
    process.exit(1);
});

