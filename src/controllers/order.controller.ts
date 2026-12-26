import { Response } from "express";
import OrderService from "../models/Order.service";
import { ExtendedRequest } from "../libs/types/member";
import { OrderInput, OrderInquiry, OrderUpdateInput } from "../libs/types/order";
import Errors, { HttpCode, Message } from "../libs/Errors";

const orderController: any = {};
const orderService = new OrderService();

orderController.createOrder = async (
  req: ExtendedRequest,
  res: Response
) => {
  try {
    console.log("createOrder");

    const memberId = req.member._id;
    const input: OrderInput = req.body;

    const result = await orderService.createOrder(memberId, input, req.get('Idempotency-Key'));

    res.status(HttpCode.CREATED).json(result);
  } catch (err) {
    console.log("Error, createOrder:", err);

    if (err instanceof Errors) {
      res.status(err.code).json({ message: err.message });
    } else {
      res.status(HttpCode.INTERNAL_SERVER_ERROR).json({
        message: Message.SOMETHING_WENT_WRONG,
      });
    }
  }
};


orderController.getOrders = async (
  req: ExtendedRequest,
  res: Response
) => {
  try {
    console.log("getOrders");

    const memberId = req.member._id;

    const inquiry: OrderInquiry = {
      page: Number(req.query.page) || 1,
      limit: Number(req.query.limit) || 10,
      orderStatus: req.query.orderStatus as any,
    };

    const result = await orderService.getOrders(memberId, inquiry);

    res.status(HttpCode.OK).json(result);
  } catch (err) {
    console.log("Error, getOrders:", err);

    if (err instanceof Errors) {
      res.status(err.code).json({ message: err.message });
    } else {
      res.status(HttpCode.INTERNAL_SERVER_ERROR).json({
        message: Message.SOMETHING_WENT_WRONG,
      });
    }
  }
};

orderController.getAllOrdersByAdmin = async (
  req: ExtendedRequest,
  res: Response
) => {
  try {
    console.log("getAllOrdersByAdmin");


    // 1. Admin yuborgan query ma'lumotlarini olamiz.
    // Masalan:
    // ?page=1&limit=10&orderStatus=PAUSE
    const inquiry: OrderInquiry = {
      page: Number(req.query.page) || 1,
      limit: Number(req.query.limit) || 10,
      orderStatus: req.query.orderStatus as any,
    };


    // 2.
    const result = await orderService.getAllOrdersByAdmin(
      inquiry
    );


    
    res.status(HttpCode.OK).json(result);

  } catch (err) {
    console.log("Error, getAllOrdersByAdmin:", err);


    // 4. Agar biz yaratgan Errors xatosi bo'lsa,
    // uning status code va message'ini qaytaramiz.
    if (err instanceof Errors) {
      res.status(err.code).json({
        message: err.message,
      });

    } else {

      // 5. Boshqa kutilmagan xatolik bo'lsa 500 qaytaramiz.
      res.status(HttpCode.INTERNAL_SERVER_ERROR).json({
        message: Message.SOMETHING_WENT_WRONG,
      });
    }
  }
};


orderController.updateOrderByAdmin = async (
  req: ExtendedRequest,
  res: Response
) => {
  try {
    console.log("updateOrderByAdmin");

    const orderId = req.params.id as string;
    const input: OrderUpdateInput = req.body;

     console.log("orderId:",orderId);
      console.log("input:",input);

    const result = await orderService.updateOrderByAdmin(
      orderId,
      input
    );

    res.status(HttpCode.OK).json(result);
  } catch (err) {
    console.log("Error, updateOrderByAdmin:", err);

    if (err instanceof Errors) {
      res.status(err.code).json({
        message: err.message,
      });
    } else {
      res.status(HttpCode.INTERNAL_SERVER_ERROR).json({
        message: Message.SOMETHING_WENT_WRONG,
      });
    }
  }
};

orderController.cancelOrder = async(req: ExtendedRequest, res: Response) =>{
  try{
   console.log("cancelOrder");

   const memberId = req.member._id
   const orderId = req.params.id as string;

   const result = await orderService.cancelOrder(memberId, orderId);

   res.status(HttpCode.OK).json(result);
  }catch (err){
     console.log("Error, cancelOrder:", err);

     if (err instanceof Errors) {
      res.status(err.code).json({
        message: err.message,
      });
     } else {
      res.status(HttpCode.INTERNAL_SERVER_ERROR).json({
        message: Message.SOMETHING_WENT_WRONG,
      });
     }

  }
};


export default orderController;
