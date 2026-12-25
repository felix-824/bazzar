import { AUTH_TIMER } from "../libs/config";
import Errors, { HttpCode, Message } from "../libs/Errors";
import { Member } from "../libs/types/member";
import jwt from "jsonwebtoken"

class AuthService {
    private readonly secretToken;

    constructor() {
        this.secretToken = process.env.SECRET_TOKEN as string;
    }

    public async createToken(payload: Member) {
        return new Promise((resolve, reject) => {
            jwt.sign(   //sign= tokenYaratuvchiFunksiya,
                { _id: String(payload._id) },
                this.secretToken, // tokenni imzolaydigan maxfiy kalit
                {
                    algorithm: 'HS256',
                    expiresIn: AUTH_TIMER * 3600,
                },
                (err, token) => {   //callback=token yaratildimi yoki error bo'ldimi?
                    if(err)
                        reject(
                    new Errors(
                        HttpCode.UNAUTHORIZED,
                        Message.TOKEN_CREATION_FAILED
                    )
                );
                else resolve(token as string);
                }
            );
        });
    }

    public async checkAuth(token: string): Promise<Pick<Member, '_id'>> {
       try {
         if (typeof token !== 'string' || !token || !this.secretToken) {
           throw new Error();
         }
         const result = jwt.verify(token, this.secretToken, { algorithms: ['HS256'] });
         if (typeof result !== 'object' || typeof result.exp !== 'number' || typeof result._id !== 'string' ||
             !/^[a-f\d]{24}$/i.test(result._id)) {
           throw new Error();
         }
         return { _id: result._id };
       } catch {
         throw new Errors(HttpCode.UNAUTHORIZED, Message.NOT_AUTHENTICATED);
       }
    }
}



export default AuthService;
