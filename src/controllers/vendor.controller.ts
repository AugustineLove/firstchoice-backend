import { Request, Response } from 'express';
import * as VendorService from '../services/vendor.service';
import { AuthRequest } from '../interface/auth-request.interface.ts';

export async function registerVendor(req: AuthRequest, res: Response) {
  console.log(req.user);
  try {
    const { businessName, businessType, address, phone, logo, openingHours, longitude, latitude } =
      req.body;

    if (!businessName || !businessType || !address || !phone) {
      res.status(400).json({
        success: false,
        message: 'businessName, businessType, address and phone are required',
      });
      return;
    }

    const vendor = await VendorService.registerVendor(req.user!.id, req.body);
    res.status(201).json({ success: true, data: vendor });
  } catch (err: any) {
    res.status(400).json({ success: false, message: err.message });
  }
}

export async function getMyVendorProfile(req: AuthRequest, res: Response) {
  try {
    const vendor = await VendorService.getMyVendorProfile(req.user!.id);
    res.status(200).json({ success: true, data: vendor });
  } catch (err: any) {
    res.status(404).json({ success: false, message: err.message });
  }
}

export async function updateVendorProfile(req: AuthRequest, res: Response) {
  try {
    const vendor = await VendorService.updateVendorProfile(
      req.user!.id,
      req.body
    );
    console.log('Updated vendor profile:', vendor);
    res.status(200).json({ success: true, data: vendor });
  } catch (err: any) {
    res.status(400).json({ success: false, message: err.message });
  }
}

export async function getVendorById(req: Request, res: Response) {
  try {
    const vendor = await VendorService.getVendorProfile(req.params.id as string);
    res.status(200).json({ success: true, data: vendor });
  } catch (err: any) {
    res.status(404).json({ success: false, message: err.message });
  }
}

export async function getVendorOrders(req: AuthRequest, res: Response) {
  try {
    const orders = await VendorService.getVendorOrders(req.user!.id);
    res.status(200).json({ success: true, data: orders });
  } catch (err: any) {
    res.status(400).json({ success: false, message: err.message });
  }
}

export async function getVendorStats(req: AuthRequest, res: Response) {
  console.log(`Body: ${req.body}`)
  try {
    const stats = await VendorService.getVendorStats(req.user!.id);
    res.status(200).json({ success: true, data: stats });
  } catch (err: any) {
    res.status(400).json({ success: false, message: err.message });
  }
}

export async function getHomeFeed(req: Request, res: Response) {
  try {
    const lat = req.query.lat != null ? Number(req.query.lat) : undefined;
    const lng = req.query.lng != null ? Number(req.query.lng) : undefined;
    const rails = await VendorService.getHomeFeed({
      lat: Number.isFinite(lat) ? lat : undefined,
      lng: Number.isFinite(lng) ? lng : undefined,
    });
    res.status(200).json({ success: true, data: rails });
  } catch (err: any) {
    res.status(400).json({ success: false, message: err.message });
  }
}

export async function getAllVendors(req: Request, res: Response) {
  try {
    const { businessType, category, search, page, limit } = req.query;
    const { vendors, meta } = await VendorService.getAllVendors({
      businessType: businessType as string,
      category: category as string,
      search: search as string,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
    res.status(200).json({ success: true, data: vendors, meta });
  } catch (err: any) {
    res.status(400).json({ success: false, message: err.message });
  }
}