import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  startOfDay, endOfDay,
  startOfWeek, endOfWeek,
  startOfMonth, endOfMonth,
  startOfYear, endOfYear,
  eachHourOfInterval, eachDayOfInterval, eachMonthOfInterval,
  format, isSameHour, isSameDay, isSameMonth, differenceInDays, parseISO
} from "date-fns";
import { toZonedTime, fromZonedTime } from "date-fns-tz";
import { getDisplayRowNumber, roundFloat } from "@/lib/utils";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const period = searchParams.get("period") || "daily"; // daily | weekly | monthly | yearly

    const TIME_ZONE = "Asia/Makassar";
    const realNow = new Date();
    const tzNow = toZonedTime(realNow, TIME_ZONE);

    let tzStartDate: Date;
    let tzEndDate: Date;

    if (period === "daily") {
      tzStartDate = startOfDay(tzNow);
      tzEndDate = endOfDay(tzNow);
    } else if (period === "weekly") {
      tzStartDate = startOfWeek(tzNow, { weekStartsOn: 1 });
      tzEndDate = endOfWeek(tzNow, { weekStartsOn: 1 });
    } else if (period === "monthly") {
      tzStartDate = startOfMonth(tzNow);
      tzEndDate = endOfMonth(tzNow);
    } else if (period === "yearly") {
      tzStartDate = startOfYear(tzNow);
      tzEndDate = endOfYear(tzNow);
    } else if (period === "custom") {
      const startParam = searchParams.get("start");
      const endParam = searchParams.get("end");
      if (!startParam || !endParam) return NextResponse.json({ error: "Missing start or end date" }, { status: 400 });
      tzStartDate = startOfDay(toZonedTime(new Date(startParam + "T00:00:00Z"), TIME_ZONE));
      tzEndDate = endOfDay(toZonedTime(new Date(endParam + "T12:00:00Z"), TIME_ZONE));
    } else {
      return NextResponse.json({ error: "Invalid period" }, { status: 400 });
    }

    const prismaStartDate = fromZonedTime(tzStartDate, TIME_ZONE);
    const prismaEndDate = fromZonedTime(tzEndDate, TIME_ZONE);

    // Fetch active references to filter out orphaned movements
    const [activeDOs, activeReceipts] = await Promise.all([
      prisma.deliveryOrder.findMany({ select: { id: true } }),
      prisma.inboundReceipt.findMany({ select: { id: true } })
    ]);
    const activeDOIds = new Set(activeDOs.map(d => d.id));
    const activeReceiptIds = new Set(activeReceipts.map(r => r.id));

    const isMovementValid = (m: any): boolean => {
      if (!m.referenceType || !m.referenceId) return true;
      if (m.referenceType === "delivery_order" || m.referenceType === "delivery_order_reversal") {
        return activeDOIds.has(m.referenceId);
      }
      if (m.referenceType === "inbound_receipt") {
        return activeReceiptIds.has(m.referenceId);
      }
      return true;
    };

    // 1. Fetch Inbound (GRN) within period
    const inbounds = await prisma.inboundReceipt.findMany({
      where: { createdAt: { gte: prismaStartDate, lte: prismaEndDate } }
    });

    // Fetch Inbound Stock Movements within period
    const inboundMovementsDb = await prisma.stockMovement.findMany({
      where: {
        movementType: "inbound",
        referenceType: "inbound_receipt",
        createdAt: { gte: prismaStartDate, lte: prismaEndDate }
      },
      include: {
        product: true
      }
    });
    const inboundMovements = inboundMovementsDb.filter(isMovementValid);

    // 2. Fetch Outbound (DO) within period based on creation or delivery
    const outbounds = await prisma.deliveryOrder.findMany({
      where: {
        OR: [
          { createdAt: { gte: prismaStartDate, lte: prismaEndDate } },
          { deliveryDate: { gte: prismaStartDate, lte: prismaEndDate } },
          { shippedAt: { gte: prismaStartDate, lte: prismaEndDate } },
          { deliveredAt: { gte: prismaStartDate, lte: prismaEndDate } }
        ]
      },
      include: { 
        customer: true, 
        driver: true,
        deliveryTicket: {
          include: { items: { include: { product: true } } }
        }
      }
    });

    const getDORelevantDate = (o: any): Date => {
      return o.deliveredAt || o.shippedAt || o.deliveryDate || o.createdAt;
    };

    // Outbound DOs (include both Picked/shipped/delivered statuses)
    const deliveredDOs = outbounds.filter(o => {
      const isOutboundStatus = ["delivered", "on_delivery", "partially_delivered"].includes(o.status);
      if (!isOutboundStatus) return false;
      const relevantDate = getDORelevantDate(o);
      return relevantDate >= prismaStartDate && relevantDate <= prismaEndDate;
    });

    // 3. Pending Deliveries (status "delivered" represents Picked - Ready to Deliver)
    const pendingDOs = await prisma.deliveryOrder.findMany({
      where: { 
        status: "delivered",
        createdAt: { gte: prismaStartDate, lte: prismaEndDate }
      },
      include: { 
        customer: true, 
        driver: true,
        deliveryTicket: {
          include: { items: { include: { product: true } } }
        }
      }
    });
    const pendingDeliveriesCount = pendingDOs.length;

    // 4. Warehouse Stock Snapshot (Liters)
    const stockLedgersDb = await prisma.stockLedger.findMany({
      where: { 
        inboundDate: { lte: prismaEndDate }
      },
      include: { 
        product: true,
        palletPosition: {
          include: { rack: true }
        }
      }
    });

    // Filter out stock ledgers that belong to deleted inbound receipts
    const validStockLedgersDb = stockLedgersDb.filter(sl => !sl.inboundReceiptId || activeReceiptIds.has(sl.inboundReceiptId));

    const movementsAfterDb = await prisma.stockMovement.findMany({
      where: {
        createdAt: { gt: prismaEndDate },
        movementType: { in: ["inbound", "outbound", "adjustment"] }
      }
    });
    const movementsAfter = movementsAfterDb.filter(isMovementValid);

    // Group current stock ledgers by product, position, and batch
    const ledgerGroups = new Map<string, typeof validStockLedgersDb>();
    for (const sl of validStockLedgersDb) {
      const key = `${sl.productId}-${sl.palletPositionId || ""}-${sl.batchNumber || ""}`;
      const group = ledgerGroups.get(key) || [];
      group.push(sl);
      ledgerGroups.set(key, group);
    }

    const movementMap = new Map<string, number>();
    for (const m of movementsAfter) {
      const key = `${m.productId}-${m.palletPositionId || ""}-${m.batchNumber || ""}`;
      let delta = 0;
      if (m.movementType === "inbound") {
        delta = m.quantity;
      } else if (m.movementType === "outbound" || m.movementType === "adjustment") {
        delta = -m.quantity;
      }
      movementMap.set(key, (movementMap.get(key) || 0) + delta);
    }

    const stockLedgers: typeof validStockLedgersDb = [];
    for (const [key, group] of ledgerGroups.entries()) {
      const totalCurrentQty = group.reduce((sum, sl) => sum + sl.quantity, 0);
      const netChangeAfter = movementMap.get(key) || 0;
      const reconstructedQty = totalCurrentQty - netChangeAfter;

      if (reconstructedQty > 0) {
        const delta = reconstructedQty - totalCurrentQty;
        
        // Add first ledger with the delta
        stockLedgers.push({
          ...group[0],
          quantity: group[0].quantity + delta,
          quantityLiter: (group[0].quantity + delta) * (group[0].product?.sizeLiter || 0)
        });

        // Add remaining ledgers in the group unchanged
        for (let i = 1; i < group.length; i++) {
          stockLedgers.push({
            ...group[i],
            quantity: group[i].quantity,
            quantityLiter: group[i].quantity * (group[i].product?.sizeLiter || 0)
          });
        }
      }
    }

    const totalWarehouseStock = roundFloat(stockLedgers.reduce((sum, sl) => sum + (sl.quantity * (sl.product?.sizeLiter || 0)), 0), 2);

    const calcOutboundLiter = (o: any) => roundFloat(o.deliveryTicket?.items?.reduce((acc: number, it: any) => acc + (it.deliveredQty * (it.product?.sizeLiter || 0)), 0) || 0, 2);

    // Unique customers delivered to in this period
    const uniqueCustomers = new Set(deliveredDOs.map(o => o.customerId));

    // 4. Accidents within period
    const incidentsCount = await prisma.incident.count({
      where: { reportedAt: { gte: prismaStartDate, lte: prismaEndDate } }
    });

    // Generate Chart Data
    let intervals: Date[] = [];
    let customGroupMode = "day"; // used if period === "custom"

    if (period === "custom") {
      const diff = differenceInDays(tzEndDate, tzStartDate);
      if (diff <= 31) {
        customGroupMode = "day";
        intervals = eachDayOfInterval({ start: tzStartDate, end: tzEndDate });
      } else {
        customGroupMode = "month";
        intervals = eachMonthOfInterval({ start: tzStartDate, end: tzEndDate });
      }
    } else if (period === "daily") {
      intervals = eachHourOfInterval({ start: tzStartDate, end: tzEndDate });
    } else if (period === "weekly") {
      intervals = eachDayOfInterval({ start: tzStartDate, end: tzEndDate });
    } else if (period === "monthly") {
      intervals = eachDayOfInterval({ start: tzStartDate, end: tzEndDate });
    } else if (period === "yearly") {
      intervals = eachMonthOfInterval({ start: tzStartDate, end: tzEndDate });
    }

    const chartData = intervals.map(intervalDate => {
      let label = "";
      if (period === "daily") label = format(intervalDate, "HH:mm");
      else if (period === "weekly") label = format(intervalDate, "EEE");
      else if (period === "monthly") label = format(intervalDate, "dd MMM");
      else if (period === "yearly") label = format(intervalDate, "MMM yyyy");
      else if (period === "custom") {
        label = customGroupMode === "day" ? format(intervalDate, "dd MMM") : format(intervalDate, "MMM yyyy");
      }

      // Sum liters for this interval
      let inboundLiters = 0;
      let outboundLiters = 0;

      if (period === "daily") {
        inboundLiters = roundFloat(inboundMovements.filter(m => isSameHour(toZonedTime(new Date(m.createdAt), TIME_ZONE), intervalDate)).reduce((sum, m) => sum + (m.quantity * (m.product?.sizeLiter || 0)), 0), 2);
        outboundLiters = roundFloat(deliveredDOs.filter(o => isSameHour(toZonedTime(getDORelevantDate(o), TIME_ZONE), intervalDate)).reduce((sum, o) => sum + calcOutboundLiter(o), 0), 2);
      } else if (period === "weekly" || period === "monthly" || (period === "custom" && customGroupMode === "day")) {
        inboundLiters = roundFloat(inboundMovements.filter(m => isSameDay(toZonedTime(new Date(m.createdAt), TIME_ZONE), intervalDate)).reduce((sum, m) => sum + (m.quantity * (m.product?.sizeLiter || 0)), 0), 2);
        outboundLiters = roundFloat(deliveredDOs.filter(o => isSameDay(toZonedTime(getDORelevantDate(o), TIME_ZONE), intervalDate)).reduce((sum, o) => sum + calcOutboundLiter(o), 0), 2);
      } else if (period === "yearly" || (period === "custom" && customGroupMode === "month")) {
        inboundLiters = roundFloat(inboundMovements.filter(m => isSameMonth(toZonedTime(new Date(m.createdAt), TIME_ZONE), intervalDate)).reduce((sum, m) => sum + (m.quantity * (m.product?.sizeLiter || 0)), 0), 2);
        outboundLiters = roundFloat(deliveredDOs.filter(o => isSameMonth(toZonedTime(getDORelevantDate(o), TIME_ZONE), intervalDate)).reduce((sum, o) => sum + calcOutboundLiter(o), 0), 2);
      }

      return {
        name: label,
        Inbound: inboundLiters,
        Outbound: outboundLiters
      };
    });

    // Summary Totals
    const totalInboundLiters = roundFloat(inboundMovements.reduce((sum, m) => sum + (m.quantity * (m.product?.sizeLiter || 0)), 0), 2);
    const totalOutboundLiters = roundFloat(deliveredDOs.reduce((sum, o) => sum + calcOutboundLiter(o), 0), 2);

    // --- Detailed Reporting ---

    // Inbound details (grouped by product)
    const inboundProductMap = new Map<string, { productCode: string, productName: string, pcs: number, liter: number }>();
    inboundMovements.forEach(m => {
      const p = m.product;
      if (p) {
        const key = p.id;
        if (!inboundProductMap.has(key)) {
          inboundProductMap.set(key, { productCode: p.productCode, productName: p.productName, pcs: 0, liter: 0 });
        }
        const current = inboundProductMap.get(key)!;
        current.pcs += m.quantity;
        current.liter = roundFloat(current.liter + (m.quantity * (p.sizeLiter || 0)), 2);
      }
    });
    const inboundDetails = Array.from(inboundProductMap.values()).map(item => ({ ...item, liter: roundFloat(item.liter, 2) })).sort((a, b) => b.liter - a.liter);

    // Outbound product details (grouped by product)
    const outboundProductMap = new Map<string, { productCode: string, productName: string, pcs: number, liter: number }>();
    deliveredDOs.forEach(doItem => {
      doItem.deliveryTicket?.items.forEach(item => {
        const p = item.product;
        if (p) {
          const key = p.id;
          if (!outboundProductMap.has(key)) {
            outboundProductMap.set(key, { productCode: p.productCode, productName: p.productName, pcs: 0, liter: 0 });
          }
          const current = outboundProductMap.get(key)!;
          current.pcs += item.deliveredQty;
          current.liter = roundFloat(current.liter + (item.deliveredQty * (p.sizeLiter || 0)), 2);
        }
      });
    });
    const outboundProductDetails = Array.from(outboundProductMap.values()).filter(item => item.pcs > 0).map(item => ({ ...item, liter: roundFloat(item.liter, 2) })).sort((a, b) => b.liter - a.liter);

    // Date the goods actually went out (export only): driver-entered delivery date,
    // otherwise when it was marked delivered / delivered / picked, otherwise creation.
    const getOutboundDate = (o: any): Date =>
      o.deliveryDate || o.shippedAt || o.deliveredAt || o.pickingCompletedAt || o.createdAt;

    // Delivered Outbound Details (By Order)
    const outboundDetails = deliveredDOs.map(doItem => ({
      id: doItem.id,
      doNumber: doItem.doNumber,
      customerName: doItem.customer.name,
      destination: doItem.deliveryTicket?.deliverToAddress || doItem.destination,
      // extra fields for the Excel export (additive; screen keeps using deliveryDate)
      outboundDate: getOutboundDate(doItem),
      pickListNo: doItem.deliveryTicket?.dtNumber || "-",
      deliverToName: doItem.deliveryTicket?.deliverToName || doItem.customer.name,
      customerAddress: doItem.deliveryTicket?.deliverToAddress || doItem.destination || "-",
      deliveryTicketNo: doItem.deliveryTicket?.delnoteNumber || "-",
      deliveryDate: doItem.deliveryDate || doItem.createdAt,
      totalPcs: doItem.deliveryTicket?.items?.reduce((acc: number, it: any) => acc + it.deliveredQty, 0) || 0,
      totalLiter: calcOutboundLiter(doItem),
      vehicleNo: doItem.vehicleNo || "-",
      driverName: doItem.driver?.fullName || "-",
      helperName: (doItem as any).helperName || "-"
    })).sort((a, b) => new Date(b.deliveryDate).getTime() - new Date(a.deliveryDate).getTime());

    // Outbound per product per delivery (Excel export "Outbound Details" sheet)
    const outboundItemDetails: Array<{
      outboundDate: Date; doNumber: string; pickListNo: string; deliveryTicketNo: string; customerName: string;
      deliverToName: string; customerAddress: string; productCode: string; productName: string; pcs: number; liter: number;
    }> = [];
    deliveredDOs.forEach(doItem => {
      const dt: any = doItem.deliveryTicket;
      (dt?.items || []).forEach((item: any) => {
        if (!item.deliveredQty || item.deliveredQty <= 0) return;
        const p = item.product;
        outboundItemDetails.push({
          outboundDate: getOutboundDate(doItem),
          doNumber: doItem.doNumber,
          pickListNo: dt?.dtNumber || "-",
          deliveryTicketNo: dt?.delnoteNumber || "-",
          customerName: doItem.customer.name,
          deliverToName: dt?.deliverToName || doItem.customer.name,
          customerAddress: dt?.deliverToAddress || doItem.destination || "-",
          productCode: p?.productCode || item.productCode,
          productName: p?.productName || item.productName || "-",
          pcs: item.deliveredQty,
          liter: roundFloat(item.deliveredQty * (p?.sizeLiter || 0), 2),
        });
      });
    });
    outboundItemDetails.sort((a, b) => new Date(b.outboundDate).getTime() - new Date(a.outboundDate).getTime() || a.doNumber.localeCompare(b.doNumber));

    // Pending Deliveries Details
    const pendingDetails = pendingDOs.map(doItem => ({
      id: doItem.id,
      doNumber: doItem.doNumber,
      customerName: doItem.customer.name,
      destination: doItem.deliveryTicket?.deliverToAddress || doItem.destination,
      status: doItem.status,
      createdAt: doItem.createdAt,
      totalPcs: doItem.deliveryTicket?.items?.reduce((acc: number, it: any) => acc + it.deliveredQty, 0) || 0,
      totalLiter: calcOutboundLiter(doItem),
      vehicleNo: doItem.vehicleNo || "-",
      driverName: doItem.driver?.fullName || "-",
      helperName: (doItem as any).helperName || "-"
    })).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    // Location label used in the Excel export (same format as the Stock sheet and the GRN list)
    const locationLabel = (pos: any): string => {
      const rack = pos?.rack;
      if (!pos || !rack) return "";
      const rackName = rack.rackCode === 'FLOOR' ? 'Floor' : rack.rackCode;
      const rowName = String(getDisplayRowNumber(rack.rackCode, pos.rowNumber)).padStart(2, '0');
      const levelName = String(pos.levelNumber).padStart(2, '0');
      return `${rackName}${rowName} - Tier ${rack.rackCode}-${rowName}${levelName}`;
    };
    // Batch text exactly as stored (never converted to a number); empty when none was recorded
    const batchText = (b: unknown): string => (b === null || b === undefined ? "" : String(b));

    // Detailed Stock Report
    const stockMap = new Map<string, { productCode: string, productName: string, location: string, pcs: number, liter: number }>();
    stockLedgers.forEach(sl => {
      const p = sl.product;
      const pos = sl.palletPosition;
      const rack = pos.rack;
      
      const rackName = rack.rackCode === 'FLOOR' ? 'Floor' : rack.rackCode;
      const displayRow = getDisplayRowNumber(rack.rackCode, pos.rowNumber);
      const rowName = String(displayRow).padStart(2, '0');
      const levelName = String(pos.levelNumber).padStart(2, '0');
      const tierName = `Tier ${rack.rackCode}-${rowName}${levelName}`;
      const locStr = `${rackName}${rowName} - ${tierName}`;
      
      const key = `${p.id}-${pos.id}`;
      if (!stockMap.has(key)) {
        stockMap.set(key, { productCode: p.productCode, productName: p.productName, location: locStr, pcs: 0, liter: 0 });
      }
      const current = stockMap.get(key)!;
      current.pcs += sl.quantity;
      current.liter = roundFloat(current.liter + (sl.quantity * (p.sizeLiter || 0)), 2);
    });
    const stockDetails = Array.from(stockMap.values()).map(item => ({ ...item, liter: roundFloat(item.liter, 2) })).sort((a, b) => b.liter - a.liter);

    // ─── Audit export (Excel): per PART NO + LOCATION NO + LOT/BATCH NO ───────────
    // Read-only: built from the same data as above, nothing is written to the database.

    // Stock: grouped by product + location + batch (stock as at the end of the period)
    const stockBatchMap = new Map<string, { productCode: string; productName: string; location: string; batch: string; pcs: number; liter: number }>();
    stockLedgers.forEach(sl => {
      const p = sl.product;
      const pos = sl.palletPosition;
      const batch = batchText(sl.batchNumber);
      const key = `${p.id}|${pos.id}|${batch}`;
      if (!stockBatchMap.has(key)) {
        stockBatchMap.set(key, { productCode: p.productCode, productName: p.productName, location: locationLabel(pos), batch, pcs: 0, liter: 0 });
      }
      const cur = stockBatchMap.get(key)!;
      cur.pcs += sl.quantity;
      cur.liter = roundFloat(cur.liter + sl.quantity * (p.sizeLiter || 0), 2);
    });
    const stockBatchDetails = Array.from(stockBatchMap.values())
      .filter(r => r.pcs !== 0)
      .sort((a, b) => a.productCode.localeCompare(b.productCode) || a.location.localeCompare(b.location) || a.batch.localeCompare(b.batch));

    // Positions and receipts referenced by the inbound movements of this period
    const positionIds = Array.from(new Set(inboundMovements.map(m => m.palletPositionId).filter((id): id is string => !!id)));
    const receiptIds = Array.from(new Set(inboundMovements.map(m => m.referenceId).filter((id): id is string => !!id)));
    const [movementPositions, movementReceipts] = await Promise.all([
      positionIds.length ? prisma.palletPosition.findMany({ where: { id: { in: positionIds } }, include: { rack: true } }) : Promise.resolve([]),
      receiptIds.length ? prisma.inboundReceipt.findMany({ where: { id: { in: receiptIds } }, select: { id: true, receiptNumber: true, receivedDate: true, customer: { select: { name: true } } } }) : Promise.resolve([]),
    ]);
    const positionById = new Map<string, any>(movementPositions.map((p: any) => [p.id, p]));
    const receiptById = new Map<string, any>(movementReceipts.map((r: any) => [r.id, r]));

    // Inbound: one row per received item line (storage location + batch received)
    const inboundItemDetails = inboundMovements.map(m => {
      const r = m.referenceId ? receiptById.get(m.referenceId) : undefined;
      return {
        productCode: m.product?.productCode || "",
        productName: m.product?.productName || "",
        location: m.palletPositionId ? locationLabel(positionById.get(m.palletPositionId)) : "",
        batch: batchText(m.batchNumber),
        pcs: m.quantity,
        liter: roundFloat(m.quantity * (m.product?.sizeLiter || 0), 2),
        inboundDate: r?.receivedDate || m.createdAt,
        grnNo: r?.receiptNumber || "",
        customerName: r?.customer?.name || "",
      };
    }).sort((a, b) => new Date(b.inboundDate).getTime() - new Date(a.inboundDate).getTime() || a.grnNo.localeCompare(b.grnNo) || a.productCode.localeCompare(b.productCode));

    // Outbound: one row per pick (location the goods were taken from + batch picked)
    const deliveredIds = deliveredDOs.map(o => o.id);
    const pickedRows = deliveredIds.length ? await prisma.dOPickingItem.findMany({
      where: { deliveryOrderId: { in: deliveredIds }, pickedQty: { gt: 0 } },
      include: { product: true, palletPosition: { include: { rack: true } } },
    }) : [];
    const picksByDtItem = new Map<string, typeof pickedRows>();
    pickedRows.forEach(pi => {
      const list = picksByDtItem.get(pi.dtItemId) || [];
      list.push(pi);
      picksByDtItem.set(pi.dtItemId, list);
    });
    const outboundBatchDetails: Array<{
      productCode: string; productName: string; location: string; batch: string; pcs: number; liter: number;
      outboundDate: Date; doNumber: string; pickListNo: string; deliveryTicketNo: string; customerName: string; deliverToName: string; customerAddress: string;
    }> = [];
    deliveredDOs.forEach(doItem => {
      const dt: any = doItem.deliveryTicket;
      const base = {
        outboundDate: getOutboundDate(doItem),
        doNumber: doItem.doNumber,
        pickListNo: dt?.dtNumber || "",
        deliveryTicketNo: dt?.delnoteNumber || "",
        customerName: doItem.customer.name,
        deliverToName: dt?.deliverToName || doItem.customer.name,
        customerAddress: dt?.deliverToAddress || doItem.destination || "",
      };
      (dt?.items || []).forEach((item: any) => {
        const picks = picksByDtItem.get(item.id) || [];
        if (picks.length) {
          picks.forEach(pi => {
            const p = pi.product || item.product;
            outboundBatchDetails.push({
              ...base,
              productCode: p?.productCode || item.productCode,
              productName: p?.productName || item.productName || "",
              location: locationLabel(pi.palletPosition),
              batch: batchText(pi.batchNumber),
              pcs: pi.pickedQty,
              liter: roundFloat(pi.pickedQty * (p?.sizeLiter || 0), 2),
            });
          });
        } else if (item.deliveredQty > 0) {
          // Older orders without pick records: still listed, location left empty
          const p = item.product;
          outboundBatchDetails.push({
            ...base,
            productCode: p?.productCode || item.productCode,
            productName: p?.productName || item.productName || "",
            location: "",
            batch: "",
            pcs: item.deliveredQty,
            liter: roundFloat(item.deliveredQty * (p?.sizeLiter || 0), 2),
          });
        }
      });
    });
    outboundBatchDetails.sort((a, b) => new Date(b.outboundDate).getTime() - new Date(a.outboundDate).getTime() || a.doNumber.localeCompare(b.doNumber) || a.productCode.localeCompare(b.productCode));

    // Employee Delivery Performance (Driver vs Helper)
    const employeeDeliveryMap = new Map<string, { employeeName: string; driverDestinationsCount: number; helperDestinationsCount: number; totalDestinationsCount: number }>();

    const getOrCreateEmployee = (name: string) => {
      const trimmed = name.trim();
      if (!employeeDeliveryMap.has(trimmed)) {
        employeeDeliveryMap.set(trimmed, {
          employeeName: trimmed,
          driverDestinationsCount: 0,
          helperDestinationsCount: 0,
          totalDestinationsCount: 0
        });
      }
      return employeeDeliveryMap.get(trimmed)!;
    };

    deliveredDOs.forEach(doItem => {
      // Driver count
      const driverName = doItem.driver?.fullName;
      if (driverName && driverName.trim() && driverName !== "-") {
        const emp = getOrCreateEmployee(driverName);
        emp.driverDestinationsCount += 1;
        emp.totalDestinationsCount += 1;
      }

      // Helper count (can be multiple separated by comma, slash, or &)
      const rawHelper = (doItem as any).helperName;
      if (rawHelper && typeof rawHelper === "string" && rawHelper.trim() && rawHelper !== "-") {
        const helpers = rawHelper.split(/[,/&]+/).map(h => h.trim()).filter(Boolean);
        helpers.forEach(helperName => {
          if (helperName) {
            const emp = getOrCreateEmployee(helperName);
            emp.helperDestinationsCount += 1;
            emp.totalDestinationsCount += 1;
          }
        });
      }
    });

    const employeeDeliveries = Array.from(employeeDeliveryMap.values()).sort((a, b) => b.totalDestinationsCount - a.totalDestinationsCount);

    return NextResponse.json({
      success: true,
      summary: {
        inbound: totalInboundLiters,
        outbound: totalOutboundLiters,
        warehouseStock: totalWarehouseStock,
        deliveredOrders: deliveredDOs.length,
        pendingDeliveries: pendingDeliveriesCount,
        accidents: incidentsCount
      },
      chartData,
      details: {
        inbound: inboundDetails,
        outboundProducts: outboundProductDetails,
        outbound: outboundDetails,
        outboundItems: outboundItemDetails,
        pending: pendingDetails,
        stock: stockDetails,
        stockBatches: stockBatchDetails,
        inboundItems: inboundItemDetails,
        outboundBatches: outboundBatchDetails,
        employeeDeliveries
      }
    });
  } catch (error: any) {
    console.error("Analytics API Error:", error);
    return NextResponse.json({ success: false, error: error.message }, { status: 500 });
  }
}
