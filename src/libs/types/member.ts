import { Request } from "express";
import type { Types } from 'mongoose';
import { MemberStatus, MemberType } from "../enums/member.enum";

export interface Member {
    _id: string | Types.ObjectId;
    memberType: MemberType;
    memberStatus: MemberStatus;
    memberNick: string;
    memberPhone: string;
    memberPassword?: string;
    memberImage?: string;
    memberPoints: number;
    authVersion?: number; // Internal only; never accepted from public input or returned in API DTOs.
    memberAddress?: string;
    memberDesc?: string;
    createdAt: Date;
    updatedAt: Date;
}

export interface MemberInput {
    memberNick: string;
    memberPhone: string;
    memberPassword: string;
    memberImage?: string;
    memberAddress?: string;
    memberDesc?: string;
}

export interface LoginInput {
    memberNick: string;
    memberPassword: string;
}

export interface MemberUpdateInput {
    memberNick?: string;
    memberPhone?: string;
    memberImage?: string;
    memberAddress?: string;
    memberDesc?: string;
}

export interface ExtendedRequest extends Request {
    member: Member;
}
