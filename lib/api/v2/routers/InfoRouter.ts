import type { Request, Response } from 'express';
import { Router } from 'express';
import type Logger from '../../../Logger';
import { getVersion } from '../../../Utils';
import type Service from '../../../service/Service';
import { successResponse } from '../../Utils';
import RouterBase from './RouterBase';

class InfoRouter extends RouterBase {
  constructor(
    logger: Logger,
    private readonly service: Service,
  ) {
    super(logger, '');
  }

  public getRouter = () => {
    /**
     * @openapi
     * tags:
     *   name: Info
     *   description: General information
     */

    const router = Router();

    /**
     * @openapi
     * /version:
     *   get:
     *     description: Version of the backend
     *     tags: [Info]
     *     responses:
     *       '200':
     *         description: Version information
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     *               required: ["version"]
     *               properties:
     *                 version:
     *                   type: string
     */
    router.get('/version', this.handleError(this.getVersion));

    /**
     * @openapi
     * /infos:
     *   get:
     *     description: Information about the configuration of the backend
     *     tags: [Info]
     *     responses:
     *       '200':
     *         description: Configuration information
     *         content:
     *           application/json:
     *             schema:
     *               type: array
     *               items:
     *                 type: string
     */
    router.get('/infos', this.handleError(this.getInfos));

    /**
     * @openapi
     * /warnings:
     *   get:
     *     description: Warnings about the configuration of the backend
     *     tags: [Info]
     *     responses:
     *       '200':
     *         description: Service warnings
     *         content:
     *           application/json:
     *             schema:
     *               type: array
     *               items:
     *                 type: string
     */
    router.get('/warnings', this.handleError(this.getWarnings));

    /**
     * @openapi
     * /rate:
     *   get:
     *     description: SwapSha. Where the rate comes from (a market price, the operator, or the configuration), how old the last market price is and whether new swaps are made
     *     tags: [Info]
     *     responses:
     *       '200':
     *         description: The state of the rate
     *         content:
     *           application/json:
     *             schema:
     *               type: object
     */
    router.get('/rate', this.handleError(this.getMarketRate));

    return router;
  };

  private getVersion = (_req: Request, res: Response) =>
    successResponse(res, {
      version: getVersion(),
    });

  private getInfos = (_req: Request, res: Response) =>
    successResponse(res, this.service.getInfos());

  private getWarnings = (_req: Request, res: Response) =>
    successResponse(res, this.service.getWarnings());

  private getMarketRate = (_req: Request, res: Response) =>
    successResponse(res, this.service.getMarketRate());
}

export default InfoRouter;
