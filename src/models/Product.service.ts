import { ProductCollection, ProductStatus } from '../libs/enums/product.enum';
import Errors, { HttpCode, Message } from '../libs/Errors';
import { T } from '../libs/types/common';
import { Product, ProductInput, ProductInquiry, ProductUpdateInput } from '../libs/types/product';
import ProductModel from '../schema/Product.model';
import { Error as MongooseError } from 'mongoose';
import { ImageWrite, conditionalImageUpdate } from '../libs/utils/upload-lifecycle';

class ProductService {
  private readonly productModel;

  constructor() {
    this.productModel = ProductModel;
  }

  public async createProduct(input: ProductInput, images?: ImageWrite): Promise<Product> {
    try {
      images?.start();
      const result = await this.productModel.create(input);
      images?.commit();
      return result;
    } catch (err) {
      if (err instanceof MongooseError.ValidationError || err instanceof MongooseError.CastError || (err as { code?: number })?.code === 11000) images?.reject();
      console.log('Error, createProduct:', err);
      throw new Errors(HttpCode.BAD_REQUEST, Message.CREATE_FAILED);
    }
  }

  public async getProducts(input: ProductInquiry): Promise<Product[]> {
    const match: any = {
      productStatus: ProductStatus.PROCESS,
    };
    if (input.productCollection) {
      match.productCollection = input.productCollection;
    }
    if (input.search) {
      match.productName = {
        $regex: input.search,  // productName ichidan searchdagi so'zni qidiradi =.search=MILK
        $options: 'i',        // katta-kichik harfni farqlamaydi 
      };
    }
    const { page = 1, limit = 10 } = input;

    const skip = (page - 1) * limit;

    let sortOption: T = {createdAt: -1 };
    if (input.sort === 'price_low') {
        sortOption ={ productPrice: 1 };
    }else if (input.sort === 'price_high') {
        sortOption = { productPrice: -1};
    }

    const shouldMixDefaultProducts =
      !input.productCollection && !input.search && !input.sort;

    if (shouldMixDefaultProducts) {
      const allProducts = await this.productModel
        .find(match)
        .sort(sortOption)
        .exec();

      const groupedProducts = new Map<ProductCollection, Product[]>();

      allProducts.forEach((product) => {
        const collection = product.productCollection;
        const currentProducts = groupedProducts.get(collection) || [];

        currentProducts.push(product);
        groupedProducts.set(collection, currentProducts);
      });

      const collectionOrder = [
        ProductCollection.FRUIT_VEGETABLE,
        ProductCollection.MEAT,
        ProductCollection.DAIRY,
        ProductCollection.BAKERY,
        ProductCollection.BEVERAGE,
        ProductCollection.SNACK,
        ProductCollection.OTHER,
      ];
      const mixedProducts: Product[] = [];

      for (let index = 0; mixedProducts.length < allProducts.length; index++) {
        let productAdded = false;

        collectionOrder.forEach((collection) => {
          const product = groupedProducts.get(collection)?.[index];

          if (product) {
            mixedProducts.push(product);
            productAdded = true;
          }
        });

        if (!productAdded) {
          break;
        }
      }

      const result = mixedProducts.slice(skip, skip + limit);

      if (!result.length) throw new Errors(HttpCode.NOT_FOUND, Message.NO_DATA_FOUND);
      return result;
    }

    const result = await this.productModel
    .find(match)   //shartlarga mos productlarni top
    .sort(sortOption)    
    .skip(skip)  //.skip(raqam 5) birinchi (raqam 1 yoki 5) tasini o'tkaz
    .limit(limit) //.limit(raqam 5) keyingi (raqam 5) tasini ol
    .exec();  //queryni bajar
    

    if (!result.length) throw new Errors(HttpCode.NOT_FOUND, Message.NO_DATA_FOUND);
    return result;
  }

  public async getProduct(productId: string): Promise<Product> {
    const result = await this.productModel.findById(productId);

    if (!result) {
      throw new Errors(HttpCode.NOT_FOUND, Message.NO_DATA_FOUND);
    }
    return result;
  }

  public async updateProduct(productId: string, input: ProductUpdateInput, images?: ImageWrite): Promise<Product> {
    const replacement = images && input.productImages;
    if (!replacement) images?.start();
    const operation = replacement ? conditionalImageUpdate(this.productModel, productId,
      { $set: input }, 'productImages', images, { new: true }) : this.productModel.findByIdAndUpdate(productId, input, { new: true });
    const result = await operation.catch((err: unknown) => {
      if (err instanceof MongooseError.ValidationError || err instanceof MongooseError.CastError || (err as { code?: number })?.code === 11000) images?.reject();
      throw err;
    });

    if (!result) {
      images?.reject();
      throw new Errors(HttpCode.NOT_FOUND, Message.NO_DATA_FOUND);
    }
    images?.commit();
    return result;
  }

  /**
 * Admin barcha productlarni ko'radi.
 * USER getProducts()dan farqli ravishda
 * bu yerda productStatus: PROCESS sharti yo'q.
 */
public async getAllProductsByAdmin(): Promise<Product[]> {
  const result = await this.productModel
    .find()
    .sort({ createdAt: -1 })
    .exec();

  return result;
}
}

export default ProductService;
