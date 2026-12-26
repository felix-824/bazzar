import { NextFunction, Request, Response } from 'express';
import { T } from '../libs/types/common';
import { ExtendedRequest, LoginInput, Member, MemberInput, MemberUpdateInput } from '../libs/types/member';
import MemberService from '../models/Member.service';
import Errors, { HttpCode, Message } from '../libs/Errors';
import AuthService from '../models/Auth.service';
import { authCookieOptions, clearAuthCookie } from '../libs/security';
import { MemberType } from '../libs/enums/member.enum';
import { imageWrite, finishImages } from '../libs/utils/uploader';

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
    const result: Member = await memberService.login(input);

    const token = await authService.createToken(result);

    res.cookie('accessToken', token, authCookieOptions());
    res.status(HttpCode.OK).json({ member: result });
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
    clearAuthCookie(res);
    res.status(HttpCode.OK).json({
      logout: true,
    });
  } catch (err) {
    console.log('Error, logout', err);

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
    const identity = await authService.checkAuth(token);
    req.member = await memberService.getActiveMember(identity._id);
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
      const member = await memberService.getActiveMember(req.member?._id);
      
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
