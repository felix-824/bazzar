import { Types } from 'mongoose';
import { createHash } from 'crypto';
import OrderModel, { CHECKOUT_INDEX } from '../schema/Order.model';
import OrderItemModel from '../schema/OrderItem.model';
import { Order, OrderInput, OrderInquiry, OrderUpdateInput } from '../libs/types/order';
import { shapeIntoMongooseObjectId } from '../libs/config';
import Errors, { HttpCode, Message } from '../libs/Errors';
import { OrderStatus } from '../libs/enums/order.enum';
import ProductModel from '../schema/Product.model';
import { ProductStatus } from '../libs/enums/product.enum';
import type { Member } from '../libs/types/member';
import { orderTransaction } from '../libs/order-transaction';

const readyStores = new WeakMap<object, object>();
export const orderStoreReady = () => OrderModel.db.readyState === 1 && Boolean(OrderModel.db.db) && readyStores.get(OrderModel) === OrderModel.db.db;
export async function initializeOrderStore(): Promise<void> {
  readyStores.delete(OrderModel);
  if (OrderModel.db.readyState !== 1 || !OrderModel.db.db) throw new Error('Order store unavailable');
  const topology = await OrderModel.db.db.command({ hello: 1, maxTimeMS: 5000 });
  if ((!topology.setName && topology.msg !== 'isdbgrid') || !Number.isFinite(topology.logicalSessionTimeoutMinutes)) {
    throw new Error('MongoDB transaction support required');
  }
  await OrderModel.collection.createIndex(CHECKOUT_INDEX.key, { ...CHECKOUT_INDEX.options, maxTimeMS: 5000 });
  const indexes = await OrderModel.collection.listIndexes({ maxTimeMS: 5000 }).toArray();
  const index = indexes.find(value => value.name === CHECKOUT_INDEX.options.name);
  if (!index?.unique || index.sparse || index.collation ||
      JSON.stringify(index.key) !== JSON.stringify(CHECKOUT_INDEX.key) ||
      JSON.stringify(index.partialFilterExpression) !== JSON.stringify(CHECKOUT_INDEX.options.partialFilterExpression)) {
    throw new Error('Required checkout index unavailable');
  }
  // Create the item collection/index before the first snapshot transaction.
  await OrderItemModel.collection.createIndex({ orderId: 1 }, { name: 'order_items_order', maxTimeMS: 5000 });
  readyStores.set(OrderModel, OrderModel.db.db);
}

function objectId(value: unknown): Types.ObjectId {
  if (!(typeof value === 'string' || value instanceof Types.ObjectId) || !/^[a-f\d]{24}$/i.test(String(value))) {
    throw new Errors(HttpCode.BAD_REQUEST, Message.CREATE_FAILED);
  }
  return new Types.ObjectId(String(value));
}

export function normalizeOrderItems(input: unknown): { productId: Types.ObjectId; itemQuantity: number }[] {
  const items = (input as OrderInput | null)?.orderItems;
  if (!Array.isArray(items) || !items.length || items.length > 100) throw new Errors(HttpCode.BAD_REQUEST, Message.CREATE_FAILED);
  const grouped = new Map<string, number>();
  for (const item of items) {
    const id = objectId(item?.productId).toHexString();
    if (!Number.isSafeInteger(item?.itemQuantity) || item.itemQuantity <= 0) throw new Errors(HttpCode.BAD_REQUEST, Message.CREATE_FAILED);
    const quantity = (grouped.get(id) || 0) + item.itemQuantity;
    if (!Number.isSafeInteger(quantity)) throw new Errors(HttpCode.BAD_REQUEST, Message.CREATE_FAILED);
    grouped.set(id, quantity);
  }
  return [...grouped].sort(([a], [b]) => a.localeCompare(b)).map(([id, quantity]) => ({ productId: new Types.ObjectId(id), itemQuantity: quantity }));
}

function publicOrder(order: Order): Order {
  const result = { ...order };
  delete result.checkoutKey;
  delete result.checkoutFingerprint;
  return result;
}

class OrderService {
  private readonly orderModel;
  private readonly orderItemModel;
  private readonly productModel;

  constructor() {
    this.orderModel = OrderModel;
    this.orderItemModel = OrderItemModel;
    this.productModel = ProductModel;
  }

  public async createOrder(memberId: Member['_id'], input: OrderInput, requestKey: unknown): Promise<Order> {
    const owner = objectId(memberId);
    const items = normalizeOrderItems(input);
    if (typeof requestKey !== 'string' || !/^[a-zA-Z0-9_-]{16,128}$/.test(requestKey)) {
      throw new Errors(HttpCode.BAD_REQUEST, Message.CREATE_FAILED);
    }
    if (this.orderModel.db.readyState !== 1 || readyStores.get(this.orderModel) !== this.orderModel.db.db) {
      throw new Error('Checkout index not initialized');
    }
    const fingerprint = createHash('sha256').update(JSON.stringify(items)).digest('hex');
    const existing = async () => {
      const order = await this.orderModel.findOne({ memberId: owner, checkoutKey: requestKey })
        .select('+checkoutFingerprint').read('primary').readConcern('linearizable').maxTimeMS(5000).lean().exec();
      if (!order) return null;
      if (order.checkoutFingerprint !== fingerprint) throw new Errors(HttpCode.BAD_REQUEST, Message.CREATE_FAILED);
      return publicOrder(order);
    };
    const replay = await existing();
    if (replay) return replay;
    try {
      return await orderTransaction(this.orderModel.db, async session => {
        const [order] = await this.orderModel.create([{ memberId: owner, checkoutKey: requestKey,
          checkoutFingerprint: fingerprint, orderTotal: 3000, orderDelivery: 3000 }], { session });
        const products = await this.productModel.find({ _id: { $in: items.map(item => item.productId) } })
          .session(session).maxTimeMS(5000).lean().exec();
        const prepared = [];
        let subtotal = 0;
        for (const item of items) {
          const product = products.find(value => String(value._id) === String(item.productId));
          if (!product || product.productStatus !== ProductStatus.PROCESS) throw new Errors(HttpCode.NOT_FOUND, Message.NO_DATA_FOUND);
          if (!Number.isSafeInteger(product.productLeftCount) || product.productLeftCount < item.itemQuantity ||
              !Number.isSafeInteger(product.productPrice) || product.productPrice < 0) {
            throw new Errors(HttpCode.BAD_REQUEST, Message.CREATE_FAILED);
          }
          subtotal += product.productPrice * item.itemQuantity;
          if (!Number.isSafeInteger(subtotal + 3000)) throw new Errors(HttpCode.BAD_REQUEST, Message.CREATE_FAILED);
          prepared.push({ productId: item.productId, itemQuantity: item.itemQuantity, itemPrice: product.productPrice });
        }
        for (const item of items) {
          const changed = await this.productModel.updateOne({ _id: item.productId, productStatus: ProductStatus.PROCESS,
            productLeftCount: { $gte: item.itemQuantity } }, { $inc: { productLeftCount: -item.itemQuantity } },
            { session, maxTimeMS: 5000 }).exec();
          if (changed.matchedCount !== 1) throw new Errors(HttpCode.BAD_REQUEST, Message.CREATE_FAILED);
        }
        order.orderTotal = subtotal + 3000;
        await order.save({ session });
        await this.orderItemModel.insertMany(prepared.map(item => ({ ...item, orderId: order._id })), { session, ordered: true });
        return publicOrder(order.toObject());
      });
    } catch (error: any) {
      // A duplicate reservation may surface as E11000 or an exhausted write conflict.
      // Confirm a committed matching order; never retry writes to reconcile an uncertain result.
      if (error?.code === 11000 || error.hasErrorLabel?.('TransientTransactionError')) {
        const replay = await existing();
        if (replay) return replay;
      }
      throw error;
    }
  }

  public async getOrders(memberId: Member['_id'], inquiry: OrderInquiry): Promise<Order[]> {
    // 1. Login qilgan userning memberId sini
    // MongoDB ObjectId formatiga o'tkazamiz.
    const memberObjectId = shapeIntoMongooseObjectId(memberId);

    // 2. MongoDBda qidirish uchun filter tayyorlaymiz.
    // Faqat shu userga tegishli orderlar olinadi.
    const match: any = {
      memberId: memberObjectId,
    };

    // 3. Agar frontend orderStatus yuborsa,
    // qidiruvga status filterini ham qo'shamiz.
    // Masalan: faqat PAUSE yoki faqat FINISH orderlar.
    if (inquiry.orderStatus) {
      match.orderStatus = inquiry.orderStatus;
    }

    // 4. Orderlarni MongoDB aggregation orqali olamiz.
    const result = await this.orderModel
      .aggregate([
        // 5. Yuqorida tayyorlangan match bo'yicha orderlarni filterlaymiz.
        // Ya'ni shu userning orderlari va agar berilgan bo'lsa status bo'yicha.
        {
          $match: match,
        },
        { $project: { checkoutKey: 0, checkoutFingerprint: 0 } },

        // 6. Orderlarni updatedAt bo'yicha tartiblaymiz.
        // -1 = eng yangi yangilangan order birinchi chiqadi.
        {
          $sort: {
            updatedAt: -1,
          },
        },

        // 7. Pagination uchun oldingi sahifadagi orderlarni tashlab o'tamiz.
        // Masalan: page = 2, limit = 10 bo'lsa:
        // (2 - 1) * 10 = 10 ta orderni skip qiladi.
        {
          $skip: (inquiry.page - 1) * inquiry.limit,
        },

        // 8. Bitta sahifada nechta order qaytishini belgilaymiz.
        // Masalan limit = 10 bo'lsa, maksimum 10 ta order qaytadi.
        {
          $limit: inquiry.limit,
        },

        // 9. Har bir Orderga tegishli OrderItemlarni topamiz.
        // orders._id bilan orderItems.orderId ni solishtiradi.
        {
          $lookup: {
            from: 'orderItems',
            localField: '_id',
            foreignField: 'orderId',
            as: 'orderItems',
          },
        },

        // 10. OrderItem ichidagi productId lar orqali
        // products collectiondan mahsulot ma'lumotlarini olamiz.
        {
          $lookup: {
            from: 'products',
            localField: 'orderItems.productId',
            foreignField: '_id',
            as: 'productData',
          },
        },
      ])

      // 11. Aggregation queryni MongoDBda ishga tushiramiz.
      .exec();

    // 12. Topilgan orderlarni Controllerga qaytaramiz.
    return result;
  }

  public async getAllOrdersByAdmin(inquiry: OrderInquiry): Promise<Order[]> {
    // 1. Orderlarni filterlash uchun bo'sh match object yaratamiz.
    // Admin barcha userlarning orderlarini ko'ra oladi,
    // shuning uchun bu yerda memberId yo'q.
    const match: any = {};

    // 2. Agar admin orderStatus yuborsa,
    // faqat shu statusdagi orderlarni olamiz.
    // Masalan: PAUSE, PROCESS yoki FINISH.
    if (inquiry.orderStatus) {
      match.orderStatus = inquiry.orderStatus;
    }

    // 3. Orderlarni MongoDB aggregation orqali olamiz.
    const result = await this.orderModel
      .aggregate([
        // 4. Status bo'yicha filterlaymiz.
        // Agar orderStatus yuborilmagan bo'lsa,
        // match bo'sh bo'ladi va barcha orderlar olinadi.
        {
          $match: match,
        },

        // 5. Eng yangi yangilangan orderlarni
        // birinchi qilib chiqaramiz.
        {
          $sort: {
            updatedAt: -1,
          },
        },

        // 6. Pagination:
        // oldingi sahifadagi orderlarni tashlab o'tamiz.
        {
          $skip: (inquiry.page - 1) * inquiry.limit,
        },

        // 7. Bir sahifada nechta order chiqishini belgilaymiz.
        {
          $limit: inquiry.limit,
        },

        // 8. Har bir orderga tegishli OrderItemlarni qo'shamiz.
        {
          $lookup: {
            from: 'orderItems',
            localField: '_id',
            foreignField: 'orderId',
            as: 'orderItems',
          },
        },

        // 9. OrderItemlardagi productId orqali
        // Product ma'lumotlarini ham qo'shamiz.
        {
          $lookup: {
            from: 'products',
            localField: 'orderItems.productId',
            foreignField: '_id',
            as: 'productData',
          },
        },

        // 10. Orderni qilgan userning ma'lumotlarini ham olamiz.
        // orders.memberId bilan members._id bog'lanadi.
        {
          $lookup: {
            from: 'members',
            localField: 'memberId',
            foreignField: '_id',
            as: 'memberData',
          },
        },

         // Member password hashini frontendga yubormaymiz.
        {
          $project: {
            'memberData.memberPassword': 0,
            'memberData.authVersion': 0,
            checkoutKey: 0, checkoutFingerprint: 0,
          },
        },
      ])
      .exec();

    // 11. Topilgan barcha orderlarni Controllerga qaytaramiz.
    return result;
  }

  public async updateOrderByAdmin(orderId: string, input: OrderUpdateInput): Promise<Order> {
    const previous = input?.orderStatus === OrderStatus.PROCESS ? OrderStatus.PAUSE :
      input?.orderStatus === OrderStatus.FINISH ? OrderStatus.PROCESS : undefined;
    if (!previous) throw new Errors(HttpCode.BAD_REQUEST, Message.UPDATE_FAILED);
    const order = await this.orderModel.findOneAndUpdate({ _id: objectId(orderId), orderStatus: previous },
      { $set: { orderStatus: input.orderStatus } }, { new: true, runValidators: true, maxTimeMS: 5000,
        writeConcern: { w: 'majority', wtimeout: 5000 } }).lean().exec();
    if (!order) throw new Errors(HttpCode.BAD_REQUEST, Message.UPDATE_FAILED);
    return publicOrder(order);
  }

  public async cancelOrder(memberId: Member['_id'], orderId: string): Promise<Order> {
    const owner = objectId(memberId), id = objectId(orderId);
    return orderTransaction(this.orderModel.db, async session => {
      const order = await this.orderModel.findOneAndUpdate({ _id: id, memberId: owner, orderStatus: OrderStatus.PAUSE },
        { $set: { orderStatus: OrderStatus.DELETE } }, { new: true, runValidators: true, session, maxTimeMS: 5000 }).lean().exec();
      if (!order) throw new Errors(HttpCode.BAD_REQUEST, Message.UPDATE_FAILED);
      const rows = await this.orderItemModel.find({ orderId: id }).session(session).maxTimeMS(5000).lean().exec();
      const items = normalizeOrderItems({ orderItems: rows });
      for (const item of items) {
        const changed = await this.productModel.updateOne({ _id: item.productId,
          productLeftCount: { $gte: 0, $lte: Number.MAX_SAFE_INTEGER - item.itemQuantity, $mod: [1, 0] } },
          { $inc: { productLeftCount: item.itemQuantity } }, { session, maxTimeMS: 5000 }).exec();
        if (changed.matchedCount !== 1) throw new Errors(HttpCode.BAD_REQUEST, Message.UPDATE_FAILED);
      }
      return publicOrder(order);
    });
  }
}

export default OrderService;
