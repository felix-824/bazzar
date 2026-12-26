import { Request, Response, NextFunction } from "express";
import { T } from "../libs/types/common";
import { LoginInput, Member } from "../libs/types/member";
import { MemberType } from "../libs/enums/member.enum";
import MemberService from "../models/Member.service";
import Errors, { HttpCode, Message } from "../libs/Errors";
import ProductService from "../models/Product.service";
import { ProductInput, ProductUpdateInput } from "../libs/types/product";
import { ProductStatus } from "../libs/enums/product.enum";
import OrderService from "../models/Order.service";
import { clearSessionCookie } from '../libs/security';
import { imageWrite, finishImages, productFormInput } from '../libs/utils/uploader';

const memberService = new MemberService();
const orderService = new OrderService();
const productService = new ProductService();

const adminController: T = {};


adminController.goHome = async (
    req: Request,
    res: Response
) => {
    try {

    
        //  BARCHA PRODUCTLARNI OLAMIZ
        const products =
            await productService.getAllProductsByAdmin();


        // BARCHA ORDERLARNI OLAMIZ
        const orders =
            await orderService.getAllOrdersByAdmin({
                page: 1,
                limit: 100,
            });


        //  PRODUCT SONI
        // DELETE productlarni active product sifatida hisoblamaymiz.
        const totalProducts =
            products.filter(
                (product) =>
                    product.productStatus !== "DELETE"
            ).length;


       
    // DELETE = user cancel qilgan order haqiqiy orderlarsoniga qo'shmaymiz.
        const totalOrders =
            orders.filter(
                (order) =>
                    order.orderStatus !== "DELETE"
            ).length;

        // PAUSE order hali Admin tomonidan process qilinmagan.
        const pendingOrders =
            orders.filter(
                (order) =>
                    order.orderStatus === "PAUSE"
            ).length;
      
        //boshidagi 5 ta eng yangi orderni olamiz.
        const recentOrders =
            orders.slice(0, 5);

        // 7. HOME.EJS GA YUBORAMIZ
        res.render("home", {

            totalProducts,

            totalOrders,

            pendingOrders,

            recentOrders,

        });

    } catch (err) {

        console.log(
            "Error, Admin Dashboard:",
            err
        );

        res.redirect("/admin/login");
    }
};


adminController.getLogin = (
    req: Request,
    res: Response
) => {
    res.render("login");
};
 

adminController.processLogin = async (
    req: Request,
    res: Response
) => {
    try {
        const input: LoginInput = req.body;

        // Mavjud MemberService.login()dan foydalanamiz.
        const member: Member = await memberService.login(input);

        // Oddiy USER admin panelga kira olmaydi.
        if (member.memberType !== MemberType.ADMIN) {
            throw new Errors(
                HttpCode.FORBIDDEN,
                Message.NOT_AUTHENTICATED
            );
        }

        await new Promise<void>((resolve, reject) => req.session.regenerate(err => err ? reject(err) : resolve()));
        const sessionInstance = req.session as T;
        sessionInstance.member = member;

        await new Promise<void>((resolve, reject) => req.session.save(err => err ? reject(err) : resolve()));
        res.redirect("/admin");
    } catch (err) {
        if (req.session) {
            delete (req.session as T).member;
            await new Promise<void>(resolve => req.session.destroy(() => resolve())).catch(() => undefined);
        }
        clearSessionCookie(res);

        // Hozircha sodda qilamiz.
        // Keyinchalik login.ejs ichida error message ko'rsatamiz.
        res.redirect("/admin/login");
    }
};

// 4. Admin sessionini o'chiradi.
adminController.logout = async (
    req: Request,
    res: Response
) => {
    try {
        await new Promise<void>((resolve, reject) => req.session.destroy(err => err ? reject(err) : resolve()));
        clearSessionCookie(res);
        res.redirect("/admin/login");
    } catch {
        clearSessionCookie(res);
        res.status(Errors.standard.code).json(Errors.standard);
    }
};


adminController.verifyAdminSession = async (
    req: Request,
    res: Response,
    next: NextFunction
) => {
    const sessionInstance = req.session as T;
    try {
        const member = await memberService.getActiveMember(
            String(sessionInstance?.member?._id ?? "")
        );
        if (member.memberType !== MemberType.ADMIN) {
            throw new Errors(HttpCode.FORBIDDEN, Message.NOT_AUTHENTICATED);
        }
        sessionInstance.member = member;
        res.locals.member = member;
        return next();
    } catch {
        if (sessionInstance) delete sessionInstance.member;
        res.locals.member = undefined;
        return res.redirect("/admin/login");
    }
};


adminController.getProducts = async (
    req: Request,
    res: Response
) => {
    try {
        const products =
            await productService.getAllProductsByAdmin();

        res.render("products", {
            products,
        });
    } catch (err) {
        console.log("Error, getProducts:", err);

        res.redirect("/admin");
    }
};


 // Admin EJS panel orqali yangi product yaratadi.
 
adminController.createProduct = async (
    req: Request,
    res: Response
) => {
    try {
        const input = productFormInput(req) as ProductInput;

        if (req.files && Array.isArray(req.files)) {
            input.productImages = req.files.map(
                (file: Express.Multer.File) =>
                    file.path.replace(/\\/g, '/')
            );
        }

        await productService.createProduct(input, imageWrite(req));
        await finishImages(req);

        res.redirect("/admin/product/all");
    } catch (err) {
        await finishImages(req);
        console.log(
            "Error, Admin EJS createProduct:",
            err
        );

        res.redirect("/admin/product/all");
    }
};


adminController.updateProduct = async (
    req: Request,
    res: Response
) => {
    try {
        // 1. URL ichidan product IDni olamiz.
        // Masalan:
        // /admin/product/update/6a908d96531ab0cfe319518e
        const productId = req.params.id as string;

        // 2. Edit formdan kelgan yangi ma'lumotlar.
        const input: ProductUpdateInput = productFormInput(req);

        // 3. Agar admin yangi rasm tanlagan bo'lsa,
        // multer ularni req.files ichiga joylaydi.
        if (
            req.files &&
            Array.isArray(req.files) &&
            req.files.length > 0
        ) {
            input.productImages = req.files.map(
                (file: Express.Multer.File) =>
                    file.path.replace(/\\/g, "/")
            );
        }

        // 4. Mavjud service orqali productni yangilaymiz.
        await productService.updateProduct(
            productId,
            input, imageWrite(req)
        );
        await finishImages(req);

        // 5. JSON qaytarmaymiz.
        // EJS Products sahifasiga qaytamiz.
        res.redirect("/admin/product/all");

    } catch (err) {
        await finishImages(req);
        console.log(
            "Error, Admin EJS updateProduct:",
            err
        );

        res.redirect("/admin/product/all");
    }
};



adminController.deleteProduct = async (
    req: Request,
    res: Response
) => {
    try {

        // 1. URL paramsdan product id olamiz.
        //
        // POST /admin/product/delete/123
        //
        // req.params.id => "123"
        const productId = req.params.id as string;


        // 2. Mavjud updateProduct service methodidan
        // foydalanamiz.
        //
        // Productni MongoDBdan o'chirmaymiz.
        // Faqat statusini DELETE qilamiz.
        await productService.updateProduct(
            productId,
            {
                productStatus: ProductStatus.DELETE
            }
        );


        // 3. Update tugagandan keyin
        // Products sahifasiga qaytamiz.
        res.redirect("/admin/product/all");

    } catch (err) {

        console.log(
            "Error, Admin EJS deleteProduct:",
            err
        );

        res.redirect("/admin/product/all");
    }
};




 // Admin Orders sahifasiga kiradi
adminController.getOrders = async (
    req: Request,
    res: Response
) => {
    try {

        const inquiry = {
            page: 1,
            limit: 100,
        };
        // Bu method:barcha orderlarni orderItems productData  memberData olib keladi
        const orders =
            await orderService.getAllOrdersByAdmin(
                inquiry
            );
        // 3. Olingan orderlarni orders.ejs fayliga yuboramiz.
        
        res.render("orders", {
            orders,
        });

    } catch (err) {

        console.log(
            "Error, Admin EJS getOrders:",
            err
        );

        res.redirect("/admin");
    }
};

adminController.updateOrder = async (
    req: Request,
    res: Response
) => {
    try {
        // URLdan qaysi order ekanini olamiz.
        const orderId = req.params.id as string;

        // Formdan yangi status keladi:
        // { orderStatus: "PROCESS" }
        // yoki
        // { orderStatus: "FINISH" }
        const input = {
            orderStatus: req.body.orderStatus,
        };

        // Mavjud Service logikasidan foydalanamiz.
        await orderService.updateOrderByAdmin(
            orderId,
            input
        );

        // Update tugagach Orders sahifasiga qaytamiz.
        res.redirect("/admin/order/all");

    } catch (err) {
        console.log(
            "Error, Admin EJS updateOrder:",
            err
        );

        res.redirect("/admin/order/all");
    }
};


export default adminController;
