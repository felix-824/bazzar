import mongoose, { Schema } from 'mongoose';
import { MemberStatus, MemberType } from '../libs/enums/member.enum';
import type { Member } from '../libs/types/member';

const memberSchema = new Schema<Member & { memberPassword: string }>(
  {
    memberType: {
      type: String,
      enum: MemberType,
      default: MemberType.USER,
    },

    memberStatus: {
      type: String,
      enum: MemberStatus,
      default: MemberStatus.ACTIVE,
    },

    memberNick: {
      type: String,
      required: true,
    },

    memberPhone: {
      type: String,
      required: true,
    },

    memberPassword: {
      type: String,
      required: true,
    },

    memberImage: {
      type: String,
    },

    memberPoints: {
      type: Number,
      default: 0,
    },
    authVersion: { type: Number, default: 0, select: false, min: 0, validate: Number.isSafeInteger },

    memberAddress: {
      type: String,
    },

    memberDesc: {
      type: String,
    },
  },
  { timestamps: true, bufferCommands: false },
);

memberSchema.index({ memberNick: 1 }, { unique: true });

export default mongoose.model('Member', memberSchema);
