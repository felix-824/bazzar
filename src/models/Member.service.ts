import MemberModel from '../schema/Member.model';
import { Member, MemberInput, LoginInput, MemberUpdateInput } from '../libs/types/member';
import { MemberStatus, MemberType } from "../libs/enums/member.enum";
import Errors, { HttpCode, Message } from '../libs/Errors';
import bcrypt from 'bcryptjs';
import { shapeIntoMongooseObjectId } from '../libs/config';
import { Error as MongooseError } from 'mongoose';
import { ImageWrite, conditionalImageUpdate } from '../libs/utils/upload-lifecycle';
import { memberAuthVersion } from '../libs/types/auth';
import { authDeadline, AUTH_COMMAND_MS } from '../libs/auth-deadline';

const PROFILE_FIELDS = [
  'memberNick',
  'memberPhone',
  'memberImage',
  'memberAddress',
  'memberDesc',
] as const;

// Runtime allowlist: TypeScript types do not remove fields from HTTP input.
function pickProfileFields(input: MemberUpdateInput, errorMessage: Message): MemberUpdateInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Errors(HttpCode.BAD_REQUEST, errorMessage);
  }

  const profile: MemberUpdateInput = {};
  for (const field of PROFILE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(input, field) && input[field] !== undefined) {
      const value = input[field];
      if (typeof value !== 'string') {
        throw new Errors(HttpCode.BAD_REQUEST, errorMessage);
      }
      profile[field] = value;
    }
  }
  return profile;
}

class MemberService {
  private readonly memberModel;

  constructor() {
    this.memberModel = MemberModel;
  }

  public async signup(input: MemberInput, images?: ImageWrite): Promise<Member> {
    const profile = pickProfileFields(input, Message.CREATE_FAILED);
    if (!profile.memberNick || !profile.memberPhone ||
        typeof input.memberPassword !== 'string' || !input.memberPassword) {
      throw new Errors(HttpCode.BAD_REQUEST, Message.CREATE_FAILED);
    }

    const salt = await bcrypt.genSalt();
    const memberPassword = await bcrypt.hash(input.memberPassword, salt);

    try {
      images?.start();
      const result = await authDeadline.database(() => this.memberModel.create({
        ...profile,
        memberPassword,
        memberType: MemberType.USER,
        memberStatus: MemberStatus.ACTIVE,
        memberPoints: 0,
        authVersion: 0,
      }));
      images?.commit();
      const member = result.toObject() as Member;

      delete member.memberPassword;
      delete member.authVersion;
      return member;
    } catch (err: any) {
      if (err instanceof MongooseError.ValidationError) {
        images?.reject();
        throw new Errors(HttpCode.BAD_REQUEST, Message.CREATE_FAILED);
      }
      console.error('Error, model:signup', err);
     
      if(err.code === 11000) {
        images?.reject();
        throw new Errors(
          HttpCode.BAD_REQUEST,
          Message.USED_NICK_PHONE
        );
      }

        throw new Errors(
          HttpCode.INTERNAL_SERVER_ERROR,
          Message.SOMETHING_WENT_WRONG
        );
    }
  }

  public async login(input: LoginInput): Promise<Member> {
    return authDeadline.run(async () => {
     if (!input || typeof input.memberNick !== 'string' || !input.memberNick ||
         typeof input.memberPassword !== 'string' || !input.memberPassword) {
       throw new Errors(HttpCode.UNAUTHORIZED, Message.NOT_AUTHENTICATED);
     }

     const member = await authDeadline.database(() => this.memberModel.findOne({
      //filter=Kimni qidirish kerakligini bildiradi;
       memberNick: input.memberNick,                 
       memberStatus: {$ne: MemberStatus.DELETE}
     },
     //projection= Topilgan memberdan qaysi
     //  fieldlarni olish kerakligini bildiradi.
     {
      memberNick: 1,
      memberPassword: 1,
      memberStatus: 1
    }, { maxTimeMS: AUTH_COMMAND_MS }
    )
    .exec());
     if(!member) {
      throw new Errors(
         HttpCode.NOT_FOUND,
         Message.NO_MEMBER_NICK,
      );
     }  if ( member.memberStatus === MemberStatus.BLOCK) {
       throw new Errors(
         HttpCode.FORBIDDEN,
         Message.BLOCKED_USER,
       );
     }

     if (member.memberStatus !== MemberStatus.ACTIVE) {
       throw new Errors(HttpCode.UNAUTHORIZED, Message.NOT_AUTHENTICATED);
     }

     const isMatch = await bcrypt.compare(
      input.memberPassword,   
      member.memberPassword,
     );

     if(!isMatch){
      throw new Errors( HttpCode.UNAUTHORIZED, Message.WRONG_PASSWORD);
     }
     return this.getActiveMember(String(member._id));
    });
  }

  public async getActiveMember(memberId: string): Promise<Member> {
    if (typeof memberId !== 'string' || !/^[a-f\d]{24}$/i.test(memberId)) {
      throw new Errors(HttpCode.UNAUTHORIZED, Message.NOT_AUTHENTICATED);
    }
    const result = await authDeadline.database(() => this.memberModel
      .findById(memberId).select('+authVersion -memberPassword')
      .read('primary').readConcern('linearizable').maxTimeMS(AUTH_COMMAND_MS).lean().exec());
    if (result?.memberStatus === MemberStatus.BLOCK) {
      throw new Errors(HttpCode.FORBIDDEN, Message.BLOCKED_USER);
    }
    if (!result || result.memberStatus !== MemberStatus.ACTIVE) {
      throw new Errors(HttpCode.UNAUTHORIZED, Message.NOT_AUTHENTICATED);
    }
    return result;
  }

  public async getMemberDetail(member: Member): Promise<Member> {
     const memberId = shapeIntoMongooseObjectId(member._id);
     const result = await this.memberModel.findOne(
      {
      _id: memberId,
      memberStatus: MemberStatus.ACTIVE
     },
     {
       memberPassword: 0, authVersion: 0
     }
    ) 
     .exec();
     if(!result) {
      throw new Errors(
        HttpCode.NOT_FOUND,
        Message.NO_DATA_FOUND
      );
     }
     return result

   }
  public async updateMember(member: Member, input: MemberUpdateInput, images?: ImageWrite): Promise<Member> {
    const profile = pickProfileFields(input, Message.UPDATE_FAILED);
    if (Object.keys(profile).length === 0) {
      throw new Errors(HttpCode.BAD_REQUEST, Message.UPDATE_FAILED);
    }

    const memberId = shapeIntoMongooseObjectId(member._id);
    const replacement = images && profile.memberImage;
    if (!replacement) images?.start();
    const operation = replacement ? conditionalImageUpdate(this.memberModel, memberId,
      { $set: profile }, 'memberImage', images, { returnDocument: 'after', runValidators: true }) : this.memberModel.findOneAndUpdate(
      {_id: memberId},
      { $set: profile },
    { returnDocument: "after", runValidators: true },
    )
    .select("-memberPassword -authVersion")
    .exec();
    const result = await operation.catch((err: unknown) => {
      if (err instanceof MongooseError.ValidationError) {
        images?.reject();
        throw new Errors(HttpCode.BAD_REQUEST, Message.UPDATE_FAILED);
      }
      if ((err as { code?: number })?.code === 11000) images?.reject();
      throw err;
    });
     if(!result) {
    images?.reject();
    throw new Errors(
      HttpCode.NOT_FOUND,
      Message.UPDATE_FAILED
    );
  }
  images?.commit();
  return result;
  }

  // Trusted server-side operations only; no public logout-all or account-management route.
  public async invalidateJwtTokens(memberId: string): Promise<number> {
    return this.bumpAuthVersion(memberId);
  }
  public async setMemberStatus(memberId: string, status: MemberStatus): Promise<number> {
    if (!Object.values(MemberStatus).includes(status)) throw new Errors(HttpCode.BAD_REQUEST, Message.UPDATE_FAILED);
    return this.bumpAuthVersion(memberId, status);
  }
  private async bumpAuthVersion(memberId: string, status?: MemberStatus): Promise<number> {
    if (typeof memberId !== 'string' || !/^[a-f\d]{24}$/i.test(memberId)) throw new Errors(HttpCode.BAD_REQUEST, Message.UPDATE_FAILED);
    const result = await authDeadline.database(() => this.memberModel.findOneAndUpdate({ _id: memberId, $or: [
      { authVersion: { $exists: false } }, { authVersion: { $type: 'number', $gte: 0, $lt: Number.MAX_SAFE_INTEGER } },
    ] }, { $inc: { authVersion: 1 }, ...(status ? { $set: { memberStatus: status } } : {}) },
    { new: true, writeConcern: { w: 'majority', wtimeout: AUTH_COMMAND_MS }, maxTimeMS: AUTH_COMMAND_MS })
      .select('+authVersion -memberPassword').exec());
    if (!result) throw new Errors(HttpCode.NOT_FOUND, Message.NO_DATA_FOUND);
    if (result.authVersion === undefined) throw new Error('Authentication version acknowledgement unavailable');
    return memberAuthVersion(result.authVersion);
  }
}

export default MemberService;
