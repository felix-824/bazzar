import dotenv from "dotenv";
dotenv.config();

import mongoose from "mongoose";
import app from "./app";

mongoose
  .connect(process.env.MONGO_URL as string)
  .then(() => {
    console.log("MongoDb connection succeed");
    const PORT = process.env.PORT ?? 3001;

    const host = process.env.NODE_ENV === 'production' ? '127.0.0.1' : '0.0.0.0';
    app.listen(Number(PORT), host, () => {
    console.log(`Bazzar server is running on port ${PORT}`);
  });
})
.catch((err) => {
    console.log("ERROR on connection MongoDB", err);
});

