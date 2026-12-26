import { NextFunction, Request, Response } from 'express';
import { T } from '../libs/types/common';
import { ExtendedRequest, LoginInput, Member, MemberInput, MemberUpdateInput } from '../libs/types/member';
import MemberService from '../models/Member.service';
import Errors, { HttpCode, Message } from '../libs/Errors';
import AuthService from '../models/Auth.service';
import { authCookieOptions, clearAuthCookie } from '../libs/security';
import { MemberType } from '../libs/enums/member.enum';
import { imageWrite, finishImages } from '../libs/utils/uploader';
import { authDeadline } from '../libs/auth-deadline';

const memberService = new MemberService();
const authService = new AuthService();
const memberController: T = {};

memberController.signup = async (req: Request, res: Response) => {
  try {

    const input: MemberInput = {
      memberNick: req.body.memberNick,
      memberPhone: req.body.memberPhone,
      memberPassword: req.body.memberPassword,
      memberAddress: req.body.memberAddress,
      memberDesc: req.body.memberDesc,
    };
    if (req.file) {
      input.memberImage = req.file.path.replace(/\\/g, "/");
    }
    const result: Member = await memberService.signup(input, imageWrite(req));
    await finishImages(req);
    const token = await authService.createToken(result);

    res.cookie('accessToken', token, authCookieOptions());

    res.status(HttpCode.CREATED).json({
      member: result,
     
    });
  } catch (err) {
    await finishImages(req);
    console.log('Error, signup:', err);

    if (err instanceof Errors) {
      res.status(err.code).json(err);
    } else {
      res.status(Errors.standard.code).json(Errors.standard);
    }
  }
};

memberController.login = async (req: Request, res: Response) => {
  try {
  
    const input: LoginInput = req.body;
    const { result, token } = await authDeadline.run(async () => {
      const result: Member = await memberService.login(input);
      const token = await authService.createToken(result);
      return { result, token };
    });

    res.cookie('accessToken', token, authCookieOptions());
    const { authVersion: _authVersion, ...publicMember } = result;
    res.status(HttpCode.OK).json({ member: publicMember });
  } catch (err) {

    if (err instanceof Errors) {
      res.status(err.code).json(err);
    } else {
      res.status(Errors.standard.code).json(Errors.standard);
    }
  }
};

memberController.logout = async (req: Request, res: Response) => {
  try {
    await authDeadline.run(async () => {
      const identity = authService.readIdentity(req.cookies?.accessToken);
      const member = await memberService.getActiveMember(identity._id);
      authService.assertCurrentVersion(identity, member);
      await authService.revoke(identity);
    });
    clearAuthCookie(res);
    res.status(HttpCode.OK).json({
      logout: true,
    });
  } catch (err) {
    clearAuthCookie(res);

    if (err instanceof Errors) {
      res.status(err.code).json(err);
    } else {
      res.status(Errors.standard.code).json(Errors.standard);
    }
  }
};

  //getMemberDetail → "Shu userning HOZIRGI ma'lumotini olib ber."
memberController.getMemberDetail = async (req: ExtendedRequest, res: Response) => {
  try {
    const member: Member = req.member;
    const result = await memberService.getMemberDetail(member);
    console.log("getMemberDetail result:", result);

    res.status(HttpCode.OK).json(result);
  } catch (err) {
    if (err instanceof Errors) {
      res.status(err.code).json(err);
    } else {
      res.status(Errors.standard.code).json(Errors.standard);
    }
  }
};

memberController.updateMember = async (req: ExtendedRequest, res: Response) => {
  try{
  const member: Member = req.member;
  const input: MemberUpdateInput = {
    memberNick: req.body.memberNick,
    memberPhone: req.body.memberPhone,
    memberAddress: req.body.memberAddress,
    memberDesc: req.body.memberDesc,
  };
  if(req.file){
   input.memberImage = req.file.path.replace(/\\/g, "/");
  }
  const result = await memberService.updateMember(member, input, imageWrite(req));
  await finishImages(req);

  console.log("updateMember result:", result);

  res.status(HttpCode.OK).json(result);
  }catch(err) {
    await finishImages(req);
    if (err instanceof Errors){
      res.status(err.code).json(err)
    } else {
      res.status(Errors.standard.code).json(Errors.standard);
    }
  }
   


}


  //verifyAuth   → "Bu requestni KIM yubordi?"
memberController.verifyAuth = async (req: ExtendedRequest, res: Response, next: NextFunction) => {
  try {
    const token = req.cookies?.['accessToken'];
    if (!token) {
      throw new Errors(HttpCode.UNAUTHORIZED, Message.NOT_AUTHENTICATED);
    }
    const member = await authDeadline.run(async () => {
      const identity = await authService.checkAuth(token);
      const current = await memberService.getActiveMember(identity._id);
      authService.assertCurrentVersion(identity, current);
      return current;
    });
    delete member.authVersion;
    req.member = member;
    next();
  } catch (err) {
    if (err instanceof Errors) {
      res.status(err.code).json(err);
    } else {
      res.status(Errors.standard.code).json(Errors.standard);
    }
  }
}

 memberController.verifyAdmin = async (req: ExtendedRequest, res: Response, next: NextFunction) =>{
    try{
      const member = await memberService.getActiveMember(String(req.member?._id ?? ''));
      
      if(member.memberType !== MemberType.ADMIN) {
        throw new Errors(HttpCode.FORBIDDEN, Message.NOT_AUTHENTICATED);
      }

       req.member = member;
       next();
    }catch(err) {
      if (err instanceof Errors) {
        res.status(err.code).json(err);
      } else {
        res.status(Errors.standard.code).json(Errors.standard);
      }
    }
  }


export default memberController;
