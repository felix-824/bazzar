import { AUTH_TIMER } from "../libs/config";
import Errors, { HttpCode, Message } from "../libs/Errors";
import { Member } from "../libs/types/member";
import jwt from "jsonwebtoken"
import { randomBytes } from 'crypto';
import TokenRevocationService from './TokenRevocation.service';
import { JwtIdentity, memberAuthVersion } from '../libs/types/auth';
import { authDeadline } from '../libs/auth-deadline';

class AuthService {
    private readonly secretToken;
    private readonly revocations = new TokenRevocationService();

    constructor() {
        this.secretToken = process.env.SECRET_TOKEN as string;
    }

    public async createToken(payload: Member) {
        return authDeadline.run(() => new Promise((resolve, reject) => {
            jwt.sign(   //sign= tokenYaratuvchiFunksiya,
                { _id: String(payload._id), jti: randomBytes(32).toString('hex'), av: memberAuthVersion(payload.authVersion) },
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
        }));
    }

    public readIdentity(token: unknown): JwtIdentity {
       try {
         if (typeof token !== 'string' || !token || !this.secretToken) {
           throw new Error();
         }
         const result = jwt.verify(token, this.secretToken, { algorithms: ['HS256'] });
         if (typeof result !== 'object' || !Number.isSafeInteger(result.exp) || !Number.isSafeInteger(result.iat) ||
             (result.exp as number) <= (result.iat as number) || (result.exp as number) > 8640000000000 ||
             typeof result._id !== 'string' || !/^[a-f\d]{24}$/i.test(result._id) ||
             typeof result.jti !== 'string' || !/^[a-f\d]{64}$/.test(result.jti) ||
             !Number.isSafeInteger(result.av) || result.av < 0) {
           throw new Error();
         }
         return { _id: result._id, jti: result.jti, av: result.av, exp: result.exp as number };
       } catch {
         throw new Errors(HttpCode.UNAUTHORIZED, Message.NOT_AUTHENTICATED);
       }
    }
    public async checkAuth(token: unknown): Promise<JwtIdentity> {
      return authDeadline.run(async () => {
      const identity = this.readIdentity(token);
      // Database failures deliberately escape as generic 500; they must never authorize.
      if (await this.revocations.isRevoked(identity)) throw new Errors(HttpCode.UNAUTHORIZED, Message.NOT_AUTHENTICATED);
      return identity;
      });
    }
    public assertCurrentVersion(identity: JwtIdentity, member: Member): void {
      if (identity.av !== memberAuthVersion(member.authVersion)) throw new Errors(HttpCode.UNAUTHORIZED, Message.NOT_AUTHENTICATED);
    }
    public async revoke(identity: JwtIdentity): Promise<void> { await this.revocations.revoke(identity); }
}



export default AuthService;
