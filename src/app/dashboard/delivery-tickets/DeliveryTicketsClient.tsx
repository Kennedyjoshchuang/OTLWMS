"use client";

import { useState, useRef, useEffect } from "react";
import CreatableSelect from "react-select/creatable";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { batchMatches } from "@/lib/batch";
import { formatDate, formatDateTime, STATUS_COLOR, STATUS_LABEL, hasWriteAccess, roundFloat } from "@/lib/utils";
import { useSession } from "next-auth/react";
import {
  Search, Eye, ArrowRight, Loader2, FileUp, FileText,
  CheckCircle2, AlertCircle, Receipt, MapPin, X, Clock, Trash2, MessageSquare, AlertTriangle, Plus, Calendar
} from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";

// --- Types ---
interface LocationResult {
  productCode: string;
  lotBatchNo?: string;
  locations: { positionCode: string; rackCode: string; batchNumber: string | null; availableQty: number }[];
  batches?: { batchNumber: string; availableQty: number; oldestInboundDate: string }[];
}

interface OCRItem {
  productCode: string;
  originalParsedCode?: string;
  productName: string;
  lotBatchNo: string;
  delQtyPcs: number;
  delQtyLiter: number;
  existsInDb: boolean;
}

interface OCRFormData {
  dtNumber: string;
  orderNumber: string;
  customerPoNo: string;
  deliverToName: string;
  deliverToAddress: string;
  deliveryDate: string;
  items: OCRItem[];
}

const SIMULATED_OCR: OCRFormData = {
  dtNumber: "54018554",
  orderNumber: "W20257957",
  customerPoNo: "348095",
  deliverToName: "PT. RUPA RUPA WARNA",
  deliverToAddress: "KOMPLEK RUKO TANAH MAS, BATAM KOTA, BLOK C NO. 9 KEL. SUNGAI PANAS, INDONESIA",
  deliveryDate: "6/30/26",
  items: [
    { productCode: "2HL001UVA", originalParsedCode: "2HL001UVA", productName: "JOTAPLAST (ID) NEW WHITE 18L", lotBatchNo: "", delQtyPcs: 30, delQtyLiter: 540, existsInDb: true },
  ],
};

export default function DeliveryTicketsClient({ initialTickets, customers = [] }: { initialTickets: any[]; customers?: any[] }) {
  const router = useRouter();
  const { data: session } = useSession();
  const canWrite = session?.user ? hasWriteAccess(session.user as any, "/dashboard/delivery-tickets") : false;

  const [tickets, setTickets] = useState(initialTickets);
  const [selectedCustomerId, setSelectedCustomerId] = useState(customers?.[0]?.id || "");
  const [additionalCustomers, setAdditionalCustomers] = useState<any[]>([]);
  const [isCreatingCustomer, setIsCreatingCustomer] = useState(false);
  const [search, setSearch] = useState("");
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [ocrStep, setOcrStep] = useState<"upload" | "processing" | "review" | "saving" | "success">("upload");
  const [generatingId, setGeneratingId] = useState<string | null>(null);
  const [locations, setLocations] = useState<LocationResult[]>([]);
  const [locLoading, setLocLoading] = useState(false);
  const [formData, setFormData] = useState<OCRFormData>(SIMULATED_OCR);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [creatingDO, setCreatingDO] = useState<string | null>(null);
  const [availableProducts, setAvailableProducts] = useState<any[]>([]);
  const [scannedFileUrl, setScannedFileUrl] = useState<string | null>(null);
  const [scannedFileType, setScannedFileType] = useState<"pdf" | "image" | "excel" | "none">("none");
  const [previewMode, setPreviewMode] = useState<"scanned" | "live">("live");

  // Delete Request State
  const [deleteTarget, setDeleteTarget] = useState<any | null>(null);
  const [deleteReason, setDeleteReason] = useState("");
  const [deleteSubmitting, setDeleteSubmitting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [deleteSuccess, setDeleteSuccess] = useState(false);
  const [pendingDeleteIds, setPendingDeleteIds] = useState<Set<string>>(new Set());

  useEffect(() => {
    fetch("/api/delete-requests?status=pending")
      .then((r) => r.json())
      .then((data: any[]) => {
        if (Array.isArray(data)) {
          const ids = new Set<string>(data.filter((d) => d.targetModel === "DeliveryTicket").map((d) => d.targetId));
          setPendingDeleteIds(ids);
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (ocrStep === "review" && selectedCustomerId && formData.items.length > 0) {
      setLocLoading(true);
      fetch("/api/delivery-tickets/lookup-locations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          customerId: selectedCustomerId,
          items: formData.items.map(i => ({ productCode: i.productCode, lotBatchNo: i.lotBatchNo })),
        }),
      })
      .then(r => r.json())
      .then(data => {
        if (data.locations) setLocations(data.locations);
      })
      .catch(e => console.error(e))
      .finally(() => setLocLoading(false));
    } else if (ocrStep === "review") {
      setLocations([]);
    }
  }, [ocrStep, selectedCustomerId, formData.items]);

  useEffect(() => {
    if (selectedCustomerId) {
      fetch(`/api/products?customerId=${selectedCustomerId}`)
        .then((r) => r.json())
        .then((data) => {
          if (Array.isArray(data)) {
            setAvailableProducts(data);
          }
        })
        .catch((e) => console.error("Error fetching products:", e));
    } else {
      setAvailableProducts([]);
    }
  }, [selectedCustomerId]);

  const handleCreateDO = async (ticketId: string) => {
    setCreatingDO(ticketId);
    try {
      const res = await fetch(`/api/delivery-tickets/${ticketId}/create-do`, {
        method: "POST",
      });
      const data = await res.json();
      if (!res.ok) { alert(data.error || "Failed to create DO"); return; }
      router.push("/dashboard/deliveries");
    } catch (err) {
      console.error(err);
      alert("An error occurred while creating the DO");
    } finally {
      setCreatingDO(null);
    }
  };

  const handleGenerateInvoice = async (ticketId: string) => {
    setGeneratingId(ticketId);
    try {
      const res = await fetch("/api/invoices/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deliveryTicketId: ticketId }),
      });
      const data = await res.json();
      if (!res.ok) { alert(data.error || "Failed to generate invoice"); return; }
      setTickets(prev => prev.map(t => t.id === ticketId ? { ...t, invoice: data.invoice } : t));
    } catch (err) {
      console.error(err);
      alert("An error occurred while generating the invoice");
    } finally {
      setGeneratingId(null);
    }
  };

  const handleStartUpload = () => {
    setUploadModalOpen(true);
    setOcrStep("upload");
    setLocations([]);
    setSaveError(null);
    if (scannedFileUrl) {
      URL.revokeObjectURL(scannedFileUrl);
    }
    setScannedFileUrl(null);
    setScannedFileType("none");
    setPreviewMode("live");
    setFormData(SIMULATED_OCR);
  };

  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (scannedFileUrl) {
      URL.revokeObjectURL(scannedFileUrl);
    }
    const objectUrl = URL.createObjectURL(file);
    setScannedFileUrl(objectUrl);

    setOcrStep("processing");

    try {
      let extractedDtNumber = "";
      let extractedOrderNumber = "";
      let extractedCustomerPoNo = "";
      let extractedDeliverToName = "";
      let extractedDeliverToAddress = "";
      let extractedItems: any[] = [];

      const fileName = file.name.toLowerCase();
      const isPdf = file.type === "application/pdf" || fileName.endsWith('.pdf');
      const isImg = file.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp|tiff?)$/i.test(fileName);
      const isXls = /\.(xlsx?|csv)$/i.test(fileName);

      setScannedFileType(isPdf ? "pdf" : isImg ? "image" : isXls ? "excel" : "none");
      setPreviewMode("live");

      const isPdfOrImage = isPdf || isImg;

      let extractedDeliveryDate = "";

      if (isPdfOrImage) {
        // Handle PDF / Image Upload via API
        const formData = new FormData();
        formData.append("file", file);

        const res = await fetch("/api/delivery-tickets/parse-pdf", {
          method: "POST",
          body: formData,
        });

        if (res.ok) {
          const parsedData = await res.json();
          extractedItems = parsedData.items || [];
          extractedDtNumber = parsedData.dtNumber || "";
          extractedOrderNumber = parsedData.orderNumber || "";
          extractedCustomerPoNo = parsedData.customerPoNo || "";
          extractedDeliverToName = parsedData.deliverToName || "";
          extractedDeliverToAddress = parsedData.deliverToAddress || "";
          extractedDeliveryDate = parsedData.deliveryDate || "";
        } else {
          const errData = await res.json().catch(() => ({}));
          throw new Error(errData.error || "Failed to parse document");
        }
      } else {
        // Handle Excel Upload
        const data = await file.arrayBuffer();
        const XLSX = await import("xlsx");
        const workbook = XLSX.read(data, { type: "array" });
        const sheet = workbook.Sheets[workbook.SheetNames[0]];
        const json: any[] = XLSX.utils.sheet_to_json(sheet);

        json.forEach((row: any) => {
          const productCode = row["Product Code"] || row["Item Code"] || row["Code"] || row["Material"];
          const productName = row["Description"] || row["Product Name"] || row["Name"] || row["Material Description"];
          const batchNo = row["Batch No"] || row["Batch"] || row["Lot No"] || row["Lot"];
          const qtyPcs = row["Qty"] || row["Quantity"] || row["Qty (pcs)"] || row["Pcs"] || row["DelQty"];
          const qtyLiter = row["Qty (L)"] || row["Liter"] || row["Liters"] || row["Volume"];

          if (productCode && qtyPcs !== undefined) {
            extractedItems.push({
              productCode: String(productCode),
              productName: productName ? String(productName) : "",
              lotBatchNo: batchNo ? String(batchNo) : "",
              delQtyPcs: Number(qtyPcs) || 0,
              delQtyLiter: qtyLiter ? Number(qtyLiter) : 0,
              existsInDb: true,
            });
          }
        });
      }

      const newFormData = {
        dtNumber: extractedDtNumber,
        orderNumber: extractedOrderNumber,
        customerPoNo: extractedCustomerPoNo,
        deliverToName: extractedDeliverToName,
        deliverToAddress: extractedDeliverToAddress,
        deliveryDate: extractedDeliveryDate,
        items: extractedItems,
      };

      setFormData(newFormData);
      setOcrStep("review");
    } catch (err: any) {
      console.error(err);
      alert(err.message || "Failed to parse file.");
      setOcrStep("upload");
    }
  };

  const handleSaveAndGenerate = async () => {
    if (!selectedCustomerId) { alert("Please select a Customer before saving."); return; }
    if (!formData.dtNumber.trim()) { alert("Pick List Number is required."); return; }
    if (formData.items.length === 0) { alert("At least one item is required in the pick list."); return; }
    for (let i = 0; i < formData.items.length; i++) {
      if (!formData.items[i].productCode.trim()) {
        alert(`Item #${i + 1} requires a Product Code.`);
        return;
      }
    }
    setOcrStep("saving");
    setSaveError(null);
    try {
      const res = await fetch("/api/delivery-tickets", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...formData, customerId: selectedCustomerId }),
      });
      const data = await res.json();
      if (!res.ok) {
        setSaveError(data.error || "Failed to save pick list.");
        setOcrStep("review");
        return;
      }
      setOcrStep("success");
      // Add new ticket to list
      setTickets(prev => [data, ...prev]);
      // Close modal after short delay
      setTimeout(() => {
        setUploadModalOpen(false);
        router.refresh();
      }, 1500);
    } catch (err) {
      console.error(err);
      setSaveError("Network error. Please try again.");
      setOcrStep("review");
    }
  };

  const getLocationsForItem = (productCode: string) => {
    return locations.find(l => l.productCode === productCode)?.locations || [];
  };

  const getBatchesForItem = (productCode: string) => {
    return locations.find(l => l.productCode === productCode)?.batches || [];
  };

  const handleAddItem = () => {
    const defaultProd = availableProducts[0];
    setFormData((prev) => ({
      ...prev,
      items: [
        ...prev.items,
        {
          productCode: defaultProd?.productCode || "",
          productName: defaultProd?.productName || "",
          lotBatchNo: "",
          delQtyPcs: 1,
          delQtyLiter: defaultProd?.sizeLiter || 0,
          existsInDb: !!defaultProd,
        },
      ],
    }));
  };

  const handleRemoveItem = (index: number) => {
    setFormData((prev) => ({
      ...prev,
      items: prev.items.filter((_, i) => i !== index),
    }));
  };

  const filtered = tickets.filter(t =>
    t.dtNumber.toLowerCase().includes(search.toLowerCase()) ||
    (t.deliverToName || "").toLowerCase().includes(search.toLowerCase()) ||
    t.customer.name.toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div className="p-6">
      {/* Toolbar */}
      <div className="flex flex-col sm:flex-row justify-between sm:items-center gap-4 mb-6">
        <div className="relative w-full sm:w-80">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
          <input
            type="text"
            placeholder="Search Pick List or Deliver To..."
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="w-full pl-9 pr-4 py-2 border rounded-xl bg-slate-50 focus:ring-2 focus:ring-primary focus:border-transparent transition-all outline-none text-sm"
          />
        </div>
        {canWrite && (
          <button
            onClick={handleStartUpload}
            className="flex items-center justify-center gap-2 bg-primary hover:bg-emerald-700 text-white px-4 py-3 sm:py-2 rounded-xl font-medium transition-all shadow-lg shadow-primary/20 hover:shadow-primary/40 w-full sm:w-auto"
          >
            <FileUp className="w-5 h-5" />
            Upload Pick List
          </button>
        )}
      </div>

      {/* Mobile Card View */}
      <div className="block md:hidden space-y-4">
        {filtered.length === 0 ? (
          <div className="py-12 text-center text-slate-400 bg-white rounded-2xl border border-slate-100">
            <FileText className="w-12 h-12 mx-auto mb-3 opacity-20" />
            No pick lists found.
          </div>
        ) : filtered.map((ticket) => (
          <div key={ticket.id} className="bg-white p-4 rounded-2xl border border-slate-100 shadow-sm flex flex-col gap-3">
            <div className="flex justify-between items-start">
              <div>
                <p className="font-bold text-slate-800 text-base">{ticket.dtNumber}</p>
                <p className="text-xs text-slate-500 mt-0.5">{formatDateTime(ticket.createdAt)}</p>
              </div>
              <span className={`px-2.5 py-1 rounded-full text-[10px] font-bold text-white ${STATUS_COLOR[ticket.status] || 'bg-slate-500'}`}>
                {ticket.status === "delivered" ? "Picked" : ticket.status === "ready" ? "Waiting" : (STATUS_LABEL[ticket.status] || ticket.status)}
              </span>
            </div>
            
            <div>
              <p className="text-[10px] text-slate-400 font-bold uppercase tracking-wider mb-0.5">Deliver To</p>
              <p className="text-sm font-semibold text-slate-700">{ticket.deliverToName || ticket.customer.name}</p>
              {ticket.deliverToAddress && (
                <p className="text-xs text-slate-500 mt-0.5 line-clamp-2">{ticket.deliverToAddress}</p>
              )}
              <p className="text-xs text-slate-500 mt-1">
                Delivery Date: <span className="font-semibold text-slate-700">{ticket.deliveryDate ? formatDate(ticket.deliveryDate) : "—"}</span>
              </p>
            </div>
            
            <div className="flex justify-between items-center border-t border-slate-100 pt-3 mt-1">
              <div>
                <p className="text-[10px] text-slate-400 font-bold uppercase tracking-wider mb-0.5">Items</p>
                <p className="text-sm font-medium text-slate-700">{ticket.items.length} items</p>
              </div>
              <div className="text-right">
                <p className="text-[10px] text-slate-400 font-bold uppercase tracking-wider mb-0.5">OCR Status</p>
                <span className={`px-2 py-0.5 rounded text-[10px] font-bold text-white ${STATUS_COLOR[ticket.ocrStatus] || 'bg-slate-500'}`}>
                  {STATUS_LABEL[ticket.ocrStatus] || ticket.ocrStatus}
                </span>
              </div>
            </div>
            
            <div className="flex justify-end gap-2 pt-3 border-t border-slate-100 mt-1">
              <Link
                href={`/dashboard/delivery-tickets/${ticket.id}`}
                className="p-2.5 text-primary hover:bg-primary/10 rounded-xl transition-colors bg-primary/5 flex items-center justify-center flex-1"
              >
                <Eye className="w-4 h-4 mr-1.5" /> <span className="text-xs font-semibold">View</span>
              </Link>
              {canWrite && (
                <>
                  <button
                    onClick={() => handleCreateDO(ticket.id)}
                    disabled={creatingDO === ticket.id}
                    className="p-2.5 text-indigo-600 hover:bg-indigo-50 rounded-xl transition-colors bg-indigo-50 disabled:opacity-50 flex items-center justify-center flex-1"
                  >
                    {creatingDO === ticket.id ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <><ArrowRight className="w-4 h-4 mr-1.5" /> <span className="text-xs font-semibold">Create DO</span></>
                    )}
                  </button>
                  {pendingDeleteIds.has(ticket.id) ? (
                    <span className="p-2.5 rounded-xl text-xs font-semibold bg-yellow-100 text-yellow-700 border border-yellow-200 flex items-center justify-center px-4" title="Delete Pending">
                      <Clock className="w-4 h-4" />
                    </span>
                  ) : (
                    <button
                      onClick={() => {
                        setDeleteTarget(ticket);
                        setDeleteReason("");
                        setDeleteError("");
                        setDeleteSuccess(false);
                      }}
                      className="p-2.5 text-red-600 hover:bg-red-50 rounded-xl transition-colors bg-red-50 flex items-center justify-center px-4"
                      title="Delete"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        ))}
      </div>

      {/* Desktop Table View */}
      <div className="hidden md:block overflow-x-auto bg-white border border-slate-200 rounded-2xl shadow-sm">
        <table className="w-full text-left text-sm text-slate-600">
          <thead className="text-xs uppercase bg-slate-50 text-slate-500 border-y">
            <tr>
              <th className="px-6 py-4 font-semibold">PL Number</th>
              <th className="px-6 py-4 font-semibold">Deliver To</th>
              <th className="px-6 py-4 font-semibold">Delivery Date</th>
              <th className="px-6 py-4 font-semibold">Created</th>
              <th className="px-6 py-4 font-semibold">Items</th>
              <th className="px-6 py-4 font-semibold">OCR Status</th>
              <th className="px-6 py-4 font-semibold">Pick List Status</th>
              <th className="px-6 py-4 font-semibold text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {filtered.length === 0 ? (
              <tr>
                <td colSpan={8} className="px-6 py-12 text-center text-slate-400">
                  <FileText className="w-12 h-12 mx-auto mb-3 opacity-20" />
                  No pick lists found.
                </td>
              </tr>
            ) : filtered.map((ticket) => (
              <tr key={ticket.id} className="hover:bg-slate-50 transition-colors">
                <td className="px-6 py-4 font-medium text-slate-800">{ticket.dtNumber}</td>
                <td className="px-6 py-4 max-w-[260px]">
                  <p className="font-medium text-slate-700">{ticket.deliverToName || ticket.customer.name}</p>
                  {ticket.deliverToAddress && (
                    <p className="text-[11px] text-slate-500 mt-0.5 line-clamp-2" title={ticket.deliverToAddress}>{ticket.deliverToAddress}</p>
                  )}
                </td>
                <td className="px-6 py-4 whitespace-nowrap">
                  {ticket.deliveryDate ? formatDate(ticket.deliveryDate) : <span className="text-slate-300 italic text-xs">—</span>}
                </td>
                <td className="px-6 py-4">{formatDateTime(ticket.createdAt)}</td>
                <td className="px-6 py-4">{ticket.items.length} items</td>
                <td className="px-6 py-4">
                  <span className={`px-2.5 py-1 rounded-full text-xs font-semibold text-white ${STATUS_COLOR[ticket.ocrStatus] || 'bg-slate-500'}`}>
                    {STATUS_LABEL[ticket.ocrStatus] || ticket.ocrStatus}
                  </span>
                </td>
                <td className="px-6 py-4">
                  <span className={`px-2.5 py-1 rounded-full text-xs font-semibold text-white ${STATUS_COLOR[ticket.status] || 'bg-slate-500'}`}>
                    {ticket.status === "delivered" 
                      ? "Picked" 
                      : ticket.status === "ready" 
                      ? "Waiting to be Picked" 
                      : (STATUS_LABEL[ticket.status] || ticket.status)}
                  </span>
                </td>
                <td className="px-6 py-4 text-right">
                  <Link
                    href={`/dashboard/delivery-tickets/${ticket.id}`}
                    className="p-3 sm:p-2 text-primary hover:bg-primary/10 rounded-lg transition-colors inline-flex"
                    title="View Pick List Omega"
                  >
                    <Eye className="w-4 h-4" />
                  </Link>
                  {canWrite ? (
                    <>
                      <button
                        onClick={() => handleCreateDO(ticket.id)}
                        disabled={creatingDO === ticket.id}
                        className="p-3 sm:p-2 text-indigo-500 hover:bg-indigo-50 rounded-lg transition-colors ml-2 disabled:opacity-50 inline-flex items-center"
                        title="Create DO & Go to Outbound"
                      >
                        {creatingDO === ticket.id ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          <ArrowRight className="w-4 h-4" />
                        )}
                      </button>
                      {pendingDeleteIds.has(ticket.id) ? (
                        <span className="inline-flex items-center gap-1.5 p-3 sm:p-2 rounded-lg text-xs font-semibold bg-yellow-100 text-yellow-700 border border-yellow-200 ml-2" title="Delete Pending">
                          <Clock className="w-4 h-4" />
                        </span>
                      ) : (
                        <button
                          onClick={() => {
                            setDeleteTarget(ticket);
                            setDeleteReason("");
                            setDeleteError("");
                            setDeleteSuccess(false);
                          }}
                          className="p-3 sm:p-2 text-red-600 hover:bg-red-50 rounded-lg transition-colors ml-2 inline-flex items-center"
                          title="Pengajuan Delete"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      )}
                    </>
                  ) : (
                    <span className="text-xs text-slate-400 italic ml-2">Read-Only</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Upload / OCR Modal */}
      <Dialog open={uploadModalOpen} onOpenChange={setUploadModalOpen}>
        <DialogContent className={`bg-white transition-all duration-300 ${ocrStep === "review" ? "max-w-5xl" : "max-w-md"} max-h-[95vh] overflow-y-auto p-4 sm:p-6`}>
          <DialogHeader>
            <DialogTitle>Smart OCR Pick List Processing</DialogTitle>
            <DialogDescription>
              Upload a Pick List PDF or Image to automatically extract data using AI.
            </DialogDescription>
          </DialogHeader>

          <div className="mt-4">
            {/* Step 1: Upload */}
            {ocrStep === "upload" && (
              <div
                className="border-2 border-dashed border-slate-300 rounded-2xl p-12 flex flex-col items-center justify-center text-center cursor-pointer hover:bg-slate-50 hover:border-primary/40 transition-colors"
                onClick={() => fileInputRef.current?.click()}
              >
                <input 
                  type="file" 
                  ref={fileInputRef} 
                  className="hidden" 
                  accept=".pdf, .png, .jpg, .jpeg, .webp, .bmp, .tiff, .xlsx, .xls, .csv, image/*" 
                  onChange={handleFileUpload} 
                />
                <div className="w-16 h-16 bg-primary/10 rounded-full flex items-center justify-center mb-4">
                  <FileUp className="w-8 h-8 text-primary" />
                </div>
                <h3 className="text-lg font-semibold text-slate-700">Click to Select Pick List File</h3>
                <p className="text-slate-500 mt-2 text-sm">Supports PDF documents, images (.png, .jpg), and Excel spreadsheets.</p>
              </div>
            )}

            {/* Step 2: Processing */}
            {ocrStep === "processing" && (
              <div className="py-12 flex flex-col items-center justify-center text-center">
                <Loader2 className="w-12 h-12 text-primary animate-spin mb-4" />
                <h3 className="text-lg font-semibold text-slate-700">AI Engine is Reading the Document...</h3>
                <p className="text-slate-500 mt-2 text-sm">Extracting tables, batch numbers, and customer data.</p>
              </div>
            )}

            {/* Step 3: Saving */}
            {ocrStep === "saving" && (
              <div className="py-12 flex flex-col items-center justify-center text-center">
                <Loader2 className="w-12 h-12 text-primary animate-spin mb-4" />
                <h3 className="text-lg font-semibold text-slate-700">Saving & Generating Pick List Omega...</h3>
                <p className="text-slate-500 mt-2 text-sm">Creating Pick List and resolving warehouse locations.</p>
              </div>
            )}

            {/* Step 4: Review */}
            {ocrStep === "review" && (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                {/* Left: Document Preview (Scanned PDF vs Live Pick List Preview) */}
                <div className="bg-slate-100 rounded-xl p-3 sm:p-4 border flex flex-col">
                  <div className="flex justify-between items-center mb-3">
                    <p className="text-xs font-bold text-slate-500 uppercase">Document Preview</p>
                    <div className="flex items-center bg-slate-200 p-1 rounded-xl text-xs font-medium">
                      <button
                        type="button"
                        onClick={() => setPreviewMode("scanned")}
                        className={`px-3 py-1 rounded-lg transition-all flex items-center gap-1.5 text-[11px] ${
                          previewMode === "scanned"
                            ? "bg-white text-slate-800 font-bold shadow-sm"
                            : "text-slate-600 hover:text-slate-900"
                        }`}
                      >
                        <FileText className="w-3.5 h-3.5" /> Scanned PDF
                      </button>
                      <button
                        type="button"
                        onClick={() => setPreviewMode("live")}
                        className={`px-3 py-1 rounded-lg transition-all flex items-center gap-1.5 text-[11px] ${
                          previewMode === "live"
                            ? "bg-white text-primary font-bold shadow-sm"
                            : "text-slate-600 hover:text-slate-900"
                        }`}
                      >
                        <Eye className="w-3.5 h-3.5" /> Live Preview
                      </button>
                    </div>
                  </div>

                  {previewMode === "scanned" ? (
                    <div className="flex-1 min-h-[500px]">
                      {scannedFileType === "pdf" && scannedFileUrl ? (
                        <iframe
                          src={scannedFileUrl}
                          className="w-full h-[520px] rounded-xl border border-slate-200 shadow-inner bg-slate-50"
                          title="Scanned PDF Document"
                        />
                      ) : scannedFileType === "image" && scannedFileUrl ? (
                        <div className="h-[520px] bg-slate-900/5 border border-slate-200 rounded-xl p-2 flex items-center justify-center overflow-auto">
                          <img
                            src={scannedFileUrl}
                            className="max-h-full max-w-full object-contain rounded shadow-sm"
                            alt="Scanned Document Preview"
                          />
                        </div>
                      ) : (
                        <div className="h-[520px] bg-white border border-slate-200 border-dashed rounded-xl p-6 flex flex-col items-center justify-center text-center">
                          <div className="w-14 h-14 bg-slate-100 rounded-full flex items-center justify-center mb-3">
                            <FileText className="w-7 h-7 text-slate-400" />
                          </div>
                          <p className="font-semibold text-slate-700 text-sm">Scanned Document Preview</p>
                          <p className="text-slate-500 text-xs mt-1.5 max-w-xs leading-relaxed">
                            {scannedFileType === "excel"
                              ? "Excel spreadsheets do not have a PDF view. Switch to 'Live Preview' to see parsed table items."
                              : "This is a simulated demo upload. Upload an actual PDF or image file to view the raw document here."}
                          </p>
                          <button
                            type="button"
                            onClick={() => setPreviewMode("live")}
                            className="mt-4 px-4 py-1.5 bg-primary/10 hover:bg-primary/20 text-primary rounded-lg text-xs font-semibold transition-colors"
                          >
                            Switch to Live Preview
                          </button>
                        </div>
                      )}
                    </div>
                  ) : (
                    /* Mobile Wrapper for horizontal scroll if needed */
                    <div className="overflow-x-auto bg-white border shadow-sm rounded-lg">
                      <div className="flex flex-col p-4 sm:p-5 text-xs text-slate-800 min-w-[500px] font-sans">
                        <div className="flex justify-between items-start mb-4">
                          <div>
                            <p className="text-[10px] text-slate-500">PT. Jotun Indonesia</p>
                          </div>
                          <div className="text-center flex-1">
                            <h2 className="text-lg font-bold">Pick List</h2>
                          </div>
                          <div className="w-16"></div>
                        </div>
                        
                        <div className="grid grid-cols-2 gap-4 mb-4">
                          <div>
                            <div className="flex"><span className="w-24 shrink-0">Order Number:</span> <span className="font-bold truncate">{formData.orderNumber || "-"}</span></div>
                            <div className="flex mt-1"><span className="w-24 shrink-0">Pick List:</span> <span className="font-bold text-sm tracking-widest truncate">{formData.dtNumber || "-"}</span></div>
                            <div className="flex mt-1"><span className="w-24 shrink-0">Customer PO:</span> <span className="truncate">{formData.customerPoNo || "-"}</span></div>
                            <div className="flex mt-1"><span className="w-24 shrink-0">Route Id:</span> <span></span></div>
                          </div>
                          <div>
                            <div className="flex"><span className="w-24 shrink-0">Created:</span> <span className="truncate">{new Date().toLocaleDateString()}</span></div>
                            <div className="flex mt-1"><span className="w-24 shrink-0">Delivery Date:</span> <span className="truncate">{formData.deliveryDate || "-"}</span></div>
                            <div className="flex mt-1">
                               <span className="w-24 shrink-0">Delivery Addr:</span> 
                               <div className="flex-1">
                                 <p className="font-bold line-clamp-1">{formData.deliverToName || "-"}</p>
                                 <p className="line-clamp-2">{formData.deliverToAddress || "-"}</p>
                               </div>
                            </div>
                          </div>
                        </div>
                        
                        <div className="overflow-hidden">
                          <table className="w-full border-collapse mt-2 text-left">
                            <thead className="border-b-2 border-black">
                              <tr>
                                <th className="py-1 pr-2">#</th>
                                <th className="py-1 pr-2">Part Number</th>
                                <th className="py-1 pr-2">Description</th>
                                <th className="py-1 pr-2">Batch No</th>
                                <th className="py-1 text-center">Qty</th>
                              </tr>
                            </thead>
                            <tbody className="border-b-2 border-black divide-y divide-slate-100">
                              {formData.items.length === 0 ? (
                                <tr>
                                  <td colSpan={5} className="py-3 text-center text-slate-400 italic">No line items. Click "+ Add Item" to add line items.</td>
                                </tr>
                              ) : formData.items.map((item, i) => (
                                <tr key={i}>
                                  <td className="py-1 pr-2 text-slate-400 font-mono text-[10px]">{i + 1}</td>
                                  <td className="py-1 pr-2 bg-yellow-200/50 font-mono text-[11px] break-all">{item.productCode || "-"}</td>
                                  <td className="py-1 pr-2 line-clamp-1">{item.productName || "-"}</td>
                                  <td className="py-1 pr-2 font-mono text-[11px] text-slate-600">{item.lotBatchNo || "-"}</td>
                                  <td className="py-1 text-center font-bold">{item.delQtyPcs}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                        <div className="flex justify-end mt-4">
                          <div className="w-64">
                            <div className="flex justify-between"><span className="font-semibold">Total Quantity:</span> <span>{formData.items.reduce((acc, curr) => acc + (Number(curr.delQtyPcs) || 0), 0)}</span></div>
                            <div className="flex justify-between"><span className="font-semibold">Total Gross Weight:</span> <span>{(formData.items.reduce((acc, curr) => acc + (Number(curr.delQtyLiter) || 0), 0) * 1.3).toFixed(2)}</span></div>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                {/* Right: Extracted Data + Fully Editable Form */}
                <div className="flex flex-col">
                  <div className="bg-emerald-50 border border-emerald-200 text-emerald-700 px-4 py-3 rounded-lg mb-4 flex gap-3 items-start">
                    <CheckCircle2 className="w-5 h-5 shrink-0 mt-0.5" />
                    <div>
                      <p className="font-semibold">OCR Data Extracted</p>
                      <p className="text-sm opacity-90 mt-0.5">You can fully edit all header information, batch numbers, and line items below.</p>
                    </div>
                  </div>

                  {saveError && (
                    <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-lg mb-4 flex gap-3 items-start">
                      <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
                      <p className="text-sm">{saveError}</p>
                    </div>
                  )}

                  <div className="space-y-4 flex-1 overflow-y-auto max-h-[480px] pr-1.5">
                    {/* Header Fields Section */}
                    <div className="space-y-3 bg-slate-50/70 p-3.5 rounded-xl border border-slate-200">
                      <p className="text-xs font-bold text-slate-600 uppercase tracking-wider">Header Information</p>
                      
                      <div>
                        <label className="text-xs font-semibold text-slate-500 uppercase">Customer (Principal) *</label>
                        <CreatableSelect
                          isDisabled={isCreatingCustomer}
                          isLoading={isCreatingCustomer}
                          options={[...(customers || []), ...additionalCustomers].map(c => ({ value: c.id, label: c.name }))}
                          value={selectedCustomerId ? { value: selectedCustomerId, label: [...(customers || []), ...additionalCustomers].find(c => c.id === selectedCustomerId)?.name } : null}
                          onChange={(val: any) => {
                            setSelectedCustomerId(val ? val.value : "");
                          }}
                          onCreateOption={async (inputValue) => {
                            setIsCreatingCustomer(true);
                            setSaveError(null);
                            try {
                              const res = await fetch("/api/customers", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({ name: inputValue })
                              });
                              const data = await res.json();
                              if (!res.ok) throw new Error(data.error || "Failed to create customer");
                              
                              setAdditionalCustomers(prev => [...prev, data.customer]);
                              setSelectedCustomerId(data.customer.id);
                            } catch (err: any) {
                              setSaveError(err.message);
                            } finally {
                              setIsCreatingCustomer(false);
                            }
                          }}
                          placeholder="— Select or type new customer —"
                          formatCreateLabel={(inputValue) => `Create new customer: "${inputValue}"`}
                          className="text-sm mt-1"
                          styles={{
                            control: (base) => ({ ...base, borderRadius: "0.5rem", minHeight: "38px", borderColor: "#e2e8f0" })
                          }}
                        />
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="text-xs font-semibold text-slate-500 uppercase">Pick List Number *</label>
                          <input
                            type="text"
                            className="w-full mt-1 border rounded-lg px-3 py-2 bg-white text-sm focus:ring-1 focus:ring-primary outline-none"
                            value={formData.dtNumber}
                            onChange={e => setFormData(p => ({ ...p, dtNumber: e.target.value }))}
                          />
                        </div>
                        <div>
                          <label className="text-xs font-semibold text-slate-500 uppercase">Order Number</label>
                          <input
                            type="text"
                            className="w-full mt-1 border rounded-lg px-3 py-2 bg-white text-sm focus:ring-1 focus:ring-primary outline-none"
                            value={formData.orderNumber}
                            onChange={e => setFormData(p => ({ ...p, orderNumber: e.target.value }))}
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="text-xs font-semibold text-slate-500 uppercase">Customer PO Number</label>
                          <input
                            type="text"
                            className="w-full mt-1 border rounded-lg px-3 py-2 bg-white text-sm focus:ring-1 focus:ring-primary outline-none"
                            value={formData.customerPoNo}
                            onChange={e => setFormData(p => ({ ...p, customerPoNo: e.target.value }))}
                            placeholder="e.g. 348095"
                          />
                        </div>
                        <div>
                          <label className="text-xs font-semibold text-slate-500 uppercase">Delivery Date</label>
                          <input
                            type="text"
                            className="w-full mt-1 border rounded-lg px-3 py-2 bg-white text-sm focus:ring-1 focus:ring-primary outline-none"
                            value={formData.deliveryDate || ""}
                            onChange={e => setFormData(p => ({ ...p, deliveryDate: e.target.value }))}
                            placeholder="e.g. 6/30/26"
                          />
                        </div>
                      </div>

                      <div>
                        <label className="text-xs font-semibold text-slate-500 uppercase">Deliver To (Customer Name)</label>
                        <input
                          type="text"
                          className="w-full mt-1 border rounded-lg px-3 py-2 bg-white text-sm focus:ring-1 focus:ring-primary outline-none"
                          value={formData.deliverToName}
                          onChange={e => setFormData(p => ({ ...p, deliverToName: e.target.value }))}
                        />
                      </div>

                      <div>
                        <label className="text-xs font-semibold text-slate-500 uppercase">Delivery Address</label>
                        <textarea
                          rows={2}
                          className="w-full mt-1 border rounded-lg px-3 py-2 bg-white text-sm resize-none focus:ring-1 focus:ring-primary outline-none"
                          value={formData.deliverToAddress}
                          onChange={e => setFormData(p => ({ ...p, deliverToAddress: e.target.value }))}
                        />
                      </div>
                    </div>

                    {/* Line Items Section */}
                    <div className="space-y-3">
                      <div className="flex justify-between items-center pt-1">
                        <label className="text-xs font-bold text-slate-600 uppercase tracking-wider flex items-center gap-1.5">
                          Line Items ({formData.items.length})
                        </label>
                        <button
                          type="button"
                          onClick={handleAddItem}
                          className="flex items-center gap-1 text-xs font-semibold bg-emerald-50 text-emerald-700 hover:bg-emerald-100 border border-emerald-200 px-3 py-1.5 rounded-lg transition-colors"
                        >
                          <Plus className="w-3.5 h-3.5" /> Add Item
                        </button>
                      </div>

                      {formData.items.length === 0 ? (
                        <div className="text-xs text-slate-400 italic p-6 border border-dashed rounded-xl text-center bg-slate-50">
                          No line items added yet. Click "+ Add Item" above to add products.
                        </div>
                      ) : (
                        <div className="space-y-3">
                          {formData.items.map((item, idx) => {
                            const locs = getLocationsForItem(item.productCode);
                            return (
                              <div key={idx} className="p-3.5 bg-white border border-slate-200 rounded-xl shadow-sm hover:border-slate-300 transition-all flex flex-col gap-3">
                                {/* Header bar for line item */}
                                <div className="flex justify-between items-center border-b border-slate-100 pb-2">
                                  <div className="flex items-center gap-2">
                                    <span className="w-5 h-5 rounded-full bg-slate-100 text-slate-600 font-bold text-[11px] flex items-center justify-center">
                                      {idx + 1}
                                    </span>
                                    <span className="text-xs font-bold text-slate-700">Line Item #{idx + 1}</span>
                                  </div>
                                  <button
                                    type="button"
                                    onClick={() => handleRemoveItem(idx)}
                                    className="p-1 text-red-500 hover:bg-red-50 rounded-lg transition-colors"
                                    title="Remove Item"
                                  >
                                    <Trash2 className="w-4 h-4" />
                                  </button>
                                </div>

                                {/* Warning if unrecognized in DB */}
                                {!item.existsInDb && (
                                  <div className="flex flex-col gap-1 text-xs font-semibold text-amber-700 bg-amber-50 border border-amber-200 px-2.5 py-1.5 rounded-lg">
                                    <div className="flex items-center gap-1.5">
                                      <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                                      Unrecognized Product Code: "{item.originalParsedCode || item.productCode}"
                                    </div>
                                    <div className="text-[10px] text-amber-600 font-normal">
                                      Please select a valid product from the dropdown or update the Product Code.
                                    </div>
                                  </div>
                                )}

                                {/* Product Select */}
                                <div className="space-y-1.5">
                                  <label className="text-[10px] font-bold text-slate-400 uppercase tracking-wide">
                                    Product Code & Description
                                  </label>
                                  <select
                                    value={item.productCode}
                                    onChange={(e) => {
                                      const selectedCode = e.target.value;
                                      const p = availableProducts.find(prod => prod.productCode === selectedCode);
                                      setFormData(prev => {
                                        const newItems = [...prev.items];
                                        if (p) {
                                          newItems[idx] = {
                                            ...newItems[idx],
                                            productCode: p.productCode,
                                            productName: p.productName,
                                            delQtyLiter: roundFloat((newItems[idx].delQtyPcs || 0) * (p.sizeLiter || 0), 2),
                                            existsInDb: true
                                          };
                                        } else {
                                          newItems[idx] = {
                                            ...newItems[idx],
                                            productCode: selectedCode,
                                            existsInDb: false
                                          };
                                        }
                                        return { ...prev, items: newItems };
                                      });
                                    }}
                                    className="w-full border rounded-lg px-2.5 py-2 text-xs bg-slate-50 focus:bg-white focus:ring-1 focus:ring-primary outline-none font-mono"
                                  >
                                    {!item.existsInDb && !availableProducts.some(p => p.productCode === item.productCode) && (
                                      <option value={item.productCode}>
                                        ⚠️ {item.productCode} - {item.productName || "Unknown Custom Product"}
                                      </option>
                                    )}
                                    {availableProducts.map((p) => (
                                      <option key={p.productCode} value={p.productCode}>
                                        {p.productCode} - {p.productName} ({p.sizeLiter}L)
                                      </option>
                                    ))}
                                  </select>
                                </div>

                                {/* Lot Batch No, Qty Pcs, Volume Liter */}
                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                                  <div>
                                    <label className="text-[10px] font-bold text-slate-400 uppercase tracking-wide">Batch to Outbound First</label>
                                    {(() => {
                                      const batches = getBatchesForItem(item.productCode);
                                      const current = (item.lotBatchNo || "").trim();
                                      const matched = current ? batches.find(b => batchMatches(b.batchNumber, current)) : undefined;
                                      const currentInStock = !current || !!matched;
                                      return (
                                        <>
                                          <select
                                            value={matched ? matched.batchNumber : current}
                                            onChange={(e) => {
                                              const val = e.target.value;
                                              setFormData(prev => {
                                                const newItems = [...prev.items];
                                                newItems[idx] = { ...newItems[idx], lotBatchNo: val };
                                                return { ...prev, items: newItems };
                                              });
                                            }}
                                            disabled={locLoading}
                                            className="w-full mt-1 border rounded-lg px-2 py-1.5 text-xs bg-white focus:ring-1 focus:ring-primary outline-none font-mono"
                                          >
                                            <option value="">Auto (oldest stock first)</option>
                                            {batches.map(b => (
                                              <option key={b.batchNumber} value={b.batchNumber}>
                                                {b.batchNumber} — {b.availableQty} pcs
                                              </option>
                                            ))}
                                            {!currentInStock && (
                                              <option value={current}>⚠ {current} (not in stock)</option>
                                            )}
                                          </select>
                                          {!locLoading && !currentInStock && (
                                            <p className="text-[10px] text-amber-600 mt-1">Batch not in stock — oldest stock will be used.</p>
                                          )}
                                          {!locLoading && currentInStock && current && (() => {
                                            const chosen = matched;
                                            return chosen && chosen.availableQty < (item.delQtyPcs || 0) ? (
                                              <p className="text-[10px] text-amber-600 mt-1">Only {chosen.availableQty} pcs in this batch — rest from oldest stock.</p>
                                            ) : null;
                                          })()}
                                        </>
                                      );
                                    })()}
                                  </div>

                                  <div>
                                    <label className="text-[10px] font-bold text-slate-400 uppercase tracking-wide">Qty (pcs)</label>
                                    <input
                                      type="number"
                                      min={1}
                                      value={item.delQtyPcs}
                                      onChange={(e) => {
                                        const val = parseInt(e.target.value, 10) || 0;
                                        const p = availableProducts.find(prod => prod.productCode === item.productCode);
                                        const size = p?.sizeLiter || 0;
                                        setFormData(prev => {
                                          const newItems = [...prev.items];
                                          newItems[idx] = {
                                            ...newItems[idx],
                                            delQtyPcs: val,
                                            delQtyLiter: size > 0 ? roundFloat(val * size, 2) : newItems[idx].delQtyLiter
                                          };
                                          return { ...prev, items: newItems };
                                        });
                                      }}
                                      className="w-full mt-1 border rounded-lg px-2.5 py-1.5 text-xs bg-white focus:ring-1 focus:ring-primary outline-none font-bold"
                                    />
                                  </div>

                                  <div>
                                    <label className="text-[10px] font-bold text-slate-400 uppercase tracking-wide">Volume (Liters)</label>
                                    <input
                                      type="number"
                                      step="0.01"
                                      value={item.delQtyLiter || 0}
                                      onChange={(e) => {
                                        const val = parseFloat(e.target.value) || 0;
                                        setFormData(prev => {
                                          const newItems = [...prev.items];
                                          newItems[idx] = { ...newItems[idx], delQtyLiter: roundFloat(val, 2) };
                                          return { ...prev, items: newItems };
                                        });
                                      }}
                                      className="w-full mt-1 border rounded-lg px-2.5 py-1.5 text-xs bg-white focus:ring-1 focus:ring-primary outline-none font-semibold text-slate-700"
                                    />
                                  </div>
                                </div>

                                {/* Location Badges */}
                                <div className="flex flex-wrap gap-1.5 border-t border-slate-100 pt-2">
                                  {locLoading ? (
                                    <span className="text-[11px] text-slate-400 flex items-center gap-1">
                                      <Loader2 className="w-3 h-3 animate-spin" /> Looking up locations...
                                    </span>
                                  ) : locs.length === 0 ? (
                                    <span className="text-[11px] text-amber-600 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-full flex items-center gap-1">
                                      <Clock className="w-3 h-3" /> No warehouse stock found
                                    </span>
                                  ) : locs.map((loc: any, li: number) => (
                                    <span key={li} className="text-[11px] font-mono font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full flex items-center gap-1">
                                      <MapPin className="w-3 h-3" /> {loc.positionCode}
                                      {loc.batchNumber && <span className="font-normal text-blue-700">· {loc.batchNumber}</span>}
                                      <span className="font-normal text-emerald-600">({loc.availableQty} available)</span>
                                    </span>
                                  ))}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-col sm:flex-row gap-3 mt-5 pt-4 border-t border-slate-200">
                    <button
                      type="button"
                      onClick={() => setUploadModalOpen(false)}
                      className="flex-1 py-3 sm:py-2.5 border border-slate-300 text-slate-700 rounded-xl font-medium hover:bg-slate-50 transition-colors"
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      onClick={handleSaveAndGenerate}
                      className="flex-1 py-3 sm:py-2.5 bg-primary text-white rounded-xl font-medium hover:bg-emerald-700 transition-colors shadow-lg shadow-primary/20"
                    >
                      Save & Generate Pick List Omega
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Step 5: Success */}
            {ocrStep === "success" && (
              <div className="py-12 flex flex-col items-center justify-center text-center">
                <div className="w-16 h-16 bg-emerald-100 rounded-full flex items-center justify-center mb-4">
                  <CheckCircle2 className="w-8 h-8 text-emerald-600" />
                </div>
                <h3 className="text-xl font-bold text-slate-800">Pick List Omega Generated!</h3>
                <p className="text-slate-500 mt-2 text-sm">
                  Pick List saved successfully.
                </p>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* ── Delete Request Modal ────────────────────────────────────────── */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center">
          <div
            className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm"
            onClick={() => { if (!deleteSubmitting) { setDeleteTarget(null); } }}
          />
          <div className="relative z-10 w-full max-w-md mx-4 bg-white rounded-3xl shadow-2xl p-6">
            {deleteSuccess ? (
              <div className="flex flex-col items-center gap-4 text-center py-6">
                <div className="w-16 h-16 rounded-full bg-emerald-100 flex items-center justify-center">
                  <CheckCircle2 className="w-8 h-8 text-emerald-500" />
                </div>
                <h3 className="text-xl font-bold text-slate-800">Request Submitted!</h3>
                <p className="text-slate-500 text-sm">Your deletion request has been sent to the Owner for review.</p>
                <button
                  onClick={() => { setDeleteTarget(null); setDeleteSuccess(false); }}
                  className="mt-2 px-6 py-2.5 bg-primary text-white rounded-xl font-semibold"
                >
                  Close
                </button>
              </div>
            ) : (
              <>
                <div className="flex items-center gap-3 mb-4">
                  <div className="w-10 h-10 rounded-xl bg-red-100 flex items-center justify-center">
                    <Trash2 className="w-5 h-5 text-red-600" />
                  </div>
                  <div>
                    <h2 className="text-lg font-bold text-slate-800">Request Deletion</h2>
                    <p className="text-xs text-slate-500">Submit a deletion request to the Owner (super admin)</p>
                  </div>
                </div>

                <div className="bg-slate-50 rounded-xl p-3 mb-4">
                  <p className="text-sm font-semibold text-slate-700">{deleteTarget.dtNumber}</p>
                  <p className="text-xs text-slate-500 mt-0.5">Customer: {deleteTarget.deliverToName || deleteTarget.customer?.name}</p>
                </div>

                <div className="mb-4 p-3 bg-yellow-50 border border-yellow-100 rounded-xl text-xs text-yellow-700 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>This request will be reviewed by the <strong>super admin (Owner)</strong> before deletion is executed.</span>
                </div>

                {deleteError && (
                  <div className="mb-4 flex items-center gap-2 p-3 rounded-xl bg-red-50 border border-red-100 text-red-600 text-sm">
                    <AlertCircle className="w-4 h-4 shrink-0" />
                    {deleteError}
                  </div>
                )}

                <div className="mb-5">
                  <label className="block text-xs font-semibold text-slate-600 mb-1.5 uppercase tracking-wide">
                    Reason for Deletion (optional)
                  </label>
                  <textarea
                    value={deleteReason}
                    onChange={(e) => setDeleteReason(e.target.value)}
                    rows={3}
                    placeholder="Explain why this Pick List should be deleted..."
                    className="w-full border rounded-xl px-3 py-2.5 text-sm bg-slate-50 focus:ring-2 focus:ring-primary focus:border-transparent outline-none resize-none"
                  />
                </div>

                <div className="flex gap-3">
                  <button
                    onClick={() => { if (!deleteSubmitting) setDeleteTarget(null); }}
                    disabled={deleteSubmitting}
                    className="flex-1 py-2.5 border rounded-xl font-medium text-slate-600 hover:bg-slate-50 transition-colors disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={async () => {
                      setDeleteSubmitting(true);
                      setDeleteError("");
                      try {
                        const res = await fetch("/api/delete-requests", {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({
                            targetModel: "DeliveryTicket",
                            targetId: deleteTarget.id,
                            targetLabel: deleteTarget.dtNumber,
                            reason: deleteReason.trim() || null,
                          }),
                        });
                        const data = await res.json();
                        if (!res.ok) throw new Error(data.error || "Failed to submit request.");
                        setPendingDeleteIds((prev) => new Set([...prev, deleteTarget.id]));
                        setDeleteSuccess(true);
                      } catch (err: any) {
                        setDeleteError(err.message);
                      } finally {
                        setDeleteSubmitting(false);
                      }
                    }}
                    disabled={deleteSubmitting}
                    className="flex-1 py-2.5 bg-red-500 hover:bg-red-600 text-white rounded-xl font-semibold flex items-center justify-center gap-2 transition-all shadow-sm shadow-red-200 disabled:opacity-70"
                  >
                    {deleteSubmitting ? (
                      <><Loader2 className="w-4 h-4 animate-spin" /> Submitting…</>
                    ) : (
                      <><MessageSquare className="w-4 h-4" /> Submit Request</>
                    )}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
