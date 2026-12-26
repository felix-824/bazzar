import mongoose, { Schema } from "mongoose";
import type { Order } from '../libs/types/order';
import { OrderStatus } from "../libs/enums/order.enum";

const orderSchema = new Schema<Order>(
  {
    orderTotal: {
      type: Number,
      required: true,
    },

    orderDelivery: {
      type: Number,
      required: true,
    },

    orderStatus: {
      type: String,
      enum: OrderStatus,
      default: OrderStatus.PAUSE,
    },

    memberId: {
      type: Schema.Types.ObjectId,
      required: true,
      ref: "Member",
    },
    checkoutKey: { type: String, select: false },
    checkoutFingerprint: { type: String, select: false },
  },
  {
    timestamps: true,
    collection: "orders",
  }
);

export const CHECKOUT_INDEX = {
  key: { memberId: 1, checkoutKey: 1 } as const,
  options: { name: 'member_checkout_unique', unique: true,
    partialFilterExpression: { checkoutKey: { $type: 'string' } } },
};
orderSchema.index(CHECKOUT_INDEX.key, CHECKOUT_INDEX.options);

export default mongoose.model("Order", orderSchema);
