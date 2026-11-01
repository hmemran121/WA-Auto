import React, { useState, useEffect } from 'react';
import { 
  Fish, 
  Scale, 
  BookOpen, 
  Plus, 
  Trash2, 
  Send, 
  Copy, 
  Check, 
  Calculator, 
  AlertCircle, 
  Package, 
  DollarSign,
  Sparkles,
  Users,
  Search,
  ShoppingCart,
  Receipt,
  RefreshCw,
  Phone,
  MapPin,
  Clock,
  CheckCircle2,
  FileCheck,
  Layers,
  ChevronDown,
  Info,
  Tag,
  CheckSquare,
  Square,
  Boxes
} from 'lucide-react';
import { apiFetch, API_BASE_URL } from '../services/apiClient';

interface CatalogProduct {
  id: number;
  name: string;
  price: string;
  stock_quantity: number;
  image_url: string | null;
  category_id: number | null;
  description?: string | null;
}

interface RateRow {
  id: number | string;
  name: string;
  size: string;
  wholesaleRate: string;
  retailRate: string;
}

interface OrderItemRow {
  id: string;
  productId: number | null;
  name: string;
  grossWeightKg: number;
  pricePerKg: number;
  cutStyle: 'whole' | 'gutted_scaled' | 'steaks' | 'fillet' | 'custom';
  customLossPct: number;
  pricingBasis: 'gross' | 'net';
  showCuttingOnMemo: boolean;
}

interface CustomerOption {
  id: number;
  name: string;
  number: string;
  address: string | null;
  previous_due: string | number;
}

interface DueCustomer {
  id: number;
  name: string;
  number: string;
  company_name: string | null;
  previous_due: string | number;
  last_purchase: string | null;
}

const CUT_STYLES = [
  { id: 'whole', label: 'আস্ত মাছ (No Cutting)', loss: 0 },
  { id: 'gutted_scaled', label: 'পেট পরিষ্কার ও আঁশ তোলা', loss: 10 },
  { id: 'steaks', label: 'চাকা/পিস কাটা (Steaks)', loss: 15 },
  { id: 'fillet', label: 'ফিলে/বনলেস (Fillet)', loss: 35 },
  { id: 'custom', label: 'কাস্টম কাটিং %', loss: 0 }
] as const;

// Smart price parser for strings like "800 - 1270 Tk" or "2400"
const parseRate = (priceStr: string | null | undefined): { wholesale: string; retail: string; size: string } => {
  if (!priceStr) return { wholesale: '450', retail: '550', size: '১-২ কেজি' };
  const numbers = priceStr.match(/\d+/g);
  if (!numbers || numbers.length === 0) return { wholesale: '450', retail: '550', size: 'স্ট্যান্ডার্ড সাইজ' };
  if (numbers.length >= 2) {
    const min = parseInt(numbers[0], 10);
    const max = parseInt(numbers[1], 10);
    return {
      wholesale: String(min),
      retail: String(max),
      size: `${min >= 1000 ? (min/1000).toFixed(1) : min} - ${max >= 1000 ? (max/1000).toFixed(1) : max} সাইজ`
    };
  }
  const single = parseInt(numbers[0], 10);
  return {
    wholesale: String(Math.round(single * 0.85)),
    retail: String(single),
    size: 'স্ট্যান্ডার্ড সাইজ'
  };
};

export const FishBusinessView: React.FC = () => {
  const [activeSubTab, setActiveSubTab] = useState<'catalog' | 'broadcast' | 'orders' | 'dues'>('catalog');

  // Notification Toast
  const [toastMessage, setToastMessage] = useState<{ text: string; type: 'success' | 'error' | 'info' } | null>(null);

  const showToast = (text: string, type: 'success' | 'error' | 'info' = 'success') => {
    setToastMessage({ text, type });
    setTimeout(() => setToastMessage(null), 4000);
  };

  // =========================================================================
  // Master Product Catalog State
  // =========================================================================
  const [catalogProducts, setCatalogProducts] = useState<CatalogProduct[]>([]);
  const [catalogSearch, setCatalogSearch] = useState('');
  const [isLoadingCatalog, setIsLoadingCatalog] = useState(false);
  const [showAddProductModal, setShowAddProductModal] = useState(false);
  const [newFishName, setNewFishName] = useState('');
  const [newFishPrice, setNewFishPrice] = useState('');
  const [newFishStock, setNewFishStock] = useState('20');
  const [isAddingFish, setIsAddingFish] = useState(false);

  // =========================================================================
  // Tab 2: Rate Sheet State
  // =========================================================================
  const [rateRows, setRateRows] = useState<RateRow[]>([]);
  const [customNote, setCustomNote] = useState('আজকের সকালের ফ্রেশ নদীর মাছের সংগ্রহ। বরফ বক্সে সুরক্ষিত হোম ডেলিভারি দেওয়া হবে।');
  const [generatedSpintax, setGeneratedSpintax] = useState('');
  const [isCopiedTemplate, setIsCopiedTemplate] = useState(false);
  const [isSavingRates, setIsSavingRates] = useState(false);
  const [isSavingTemplate, setIsSavingTemplate] = useState(false);

  // Local Instant Anti-Ban Spintax Generator (Zero-latency preview)
  const buildLocalSpintax = (items: RateRow[], note = '') => {
    const today = new Date().toLocaleDateString('bn-BD', { day: 'numeric', month: 'long', year: 'numeric' });
    const itemLines = items.map(it => {
      const wholesale = it.wholesaleRate ? `   • পাইকারি দর: ৳${it.wholesaleRate} /কেজি\n` : '';
      const retail = it.retailRate ? `   • খুচরা দর: ৳${it.retailRate} /কেজি` : '';
      return `🐟 *${it.name}* (${it.size || 'স্ট্যান্ডার্ড সাইজ'})\n${wholesale}${retail}`;
    }).join('\n\n');

    return `{আসসালামু আলাইকুম|নমস্কার|সুপ্রিয় গ্রাহক},\n\n` +
      `📅 *আজকের তাজা মাছের বাজার দর (${today})*\n` +
      `{নদী ও সাগরের সম্পূর্ণ ফরমালিনমুক্ত তাজা মাছের সংগ্রহ|আজকের ভোরে সংগৃহীত ফ্রেশ মাছের দরদাম}:\n\n` +
      `${itemLines}\n\n` +
      (note ? `📌 *বিশেষ দ্রষ্টব্য:* ${note}\n\n` : '') +
      `📦 {প্যাকেজিং: থার্মোকল আইস বক্সে সুরক্ষিত ডেলিভারি|হোম ডেলিভারি সুবিধা আছে}\n` +
      `📲 {অর্ডার করতে সরাসরি মেসেজে জানান অথবা কল করুন|বুকিংয়ের জন্য আপনার পছন্দ জানান}.\n` +
      `{ধন্যবাদান্তে|আন্তরিক শুভেচ্ছাসহ},\n*{CompanyName}*`;
  };

  // Fetch live products from PostgreSQL catalog with Multi-Tier Resilience
  const loadCatalog = async () => {
    setIsLoadingCatalog(true);
    try {
      let products: CatalogProduct[] = [];

      // Tier 1: Try modular fish domain catalog endpoint
      try {
        const res = await apiFetch('/api/v1/fish/catalog');
        const data = await res.json();
        if (data?.success && Array.isArray(data?.data?.catalog) && data.data.catalog.length > 0) {
          products = data.data.catalog;
        }
      } catch (err) {
        console.warn('[FISH-CATALOG] Tier 1 fetch error, triggering Tier 2 failover:', err);
      }

      // Tier 2: Zero-Miss Resilient Failover to /api/ai-brain/products (same intelligent_product_catalog table)
      if (products.length === 0) {
        try {
          const fbRes = await fetch(`${API_BASE_URL}/api/ai-brain/products?limit=100`);
          const fbData = await fbRes.json();
          if (fbData?.success && Array.isArray(fbData?.products) && fbData.products.length > 0) {
            products = fbData.products.map((p: any) => ({
              id: p.id,
              name: p.name,
              price: p.price || '0',
              stock_quantity: p.stock_quantity ?? 10,
              stock_status: p.stock_status ?? 1,
              category_id: p.category_id,
              image_url: p.image_url,
              description: p.description
            }));
          }
        } catch (fbErr) {
          console.error('[FISH-CATALOG] Resilient AI Brain products fallback error:', fbErr);
        }
      }

      if (products.length > 0) {
        setCatalogProducts(products);

        // Pre-populate rate rows from actual database products if empty
        setRateRows(prev => {
          if (prev.length > 0) return prev;
          const initialRows: RateRow[] = products.slice(0, 8).map((p: CatalogProduct) => {
            const parsed = parseRate(p.price);
            return {
              id: p.id,
              name: p.name,
              size: parsed.size,
              wholesaleRate: parsed.wholesale,
              retailRate: parsed.retail
            };
          });
          setGeneratedSpintax(buildLocalSpintax(initialRows, customNote));
          return initialRows;
        });
      }
    } catch (e) {
      console.error('Failed to fetch fish catalog', e);
    } finally {
      setIsLoadingCatalog(false);
    }
  };

  useEffect(() => {
    loadCatalog();
  }, []);

  const handleAddFishToCatalog = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newFishName.trim()) {
      showToast('মাছের নাম প্রদান করুন', 'error');
      return;
    }
    setIsAddingFish(true);
    try {
      const res = await apiFetch('/api/v1/fish/catalog/add', {
        method: 'POST',
        body: JSON.stringify({
          name: newFishName.trim(),
          price: newFishPrice.trim() || '500',
          stockQuantity: parseInt(newFishStock, 10) || 10
        })
      });
      const data = await res.json();
      if (data.success) {
        showToast(`'${newFishName}' সফলভাবে ক্যাটালগে যুক্ত হয়েছে!`);
        setNewFishName('');
        setNewFishPrice('');
        setNewFishStock('20');
        setShowAddProductModal(false);
        loadCatalog();
      } else {
        showToast(data.error || 'মাছ যোগ করা যায়নি', 'error');
      }
    } catch (e: any) {
      showToast(e.message || 'এরর হয়েছে', 'error');
    } finally {
      setIsAddingFish(false);
    }
  };

  const handleDeleteFishFromCatalog = async (id: number, name: string) => {
    if (!confirm(`আপনি কি '${name}' ক্যাটালগ থেকে মুছে ফেলতে চান?`)) return;
    try {
      const res = await apiFetch(`/api/v1/fish/catalog/${id}`, { method: 'DELETE' });
      const data = await res.json();
      if (data.success) {
        showToast(`'${name}' ক্যাটালগ থেকে সরানো হয়েছে`);
        loadCatalog();
      }
    } catch (e: any) {
      showToast(e.message || 'এরর', 'error');
    }
  };

  const handleAddProductToRateSheet = (p: CatalogProduct) => {
    const exists = rateRows.some(r => r.id === p.id);
    if (exists) {
      showToast('এই মাছটি ইতোমধ্যে রেট শিটে রয়েছে', 'info');
      setActiveSubTab('broadcast');
      return;
    }
    const parsed = parseRate(p.price);
    const newRow: RateRow = {
      id: p.id,
      name: p.name,
      size: parsed.size,
      wholesaleRate: parsed.wholesale,
      retailRate: parsed.retail
    };
    const updated = [...rateRows, newRow];
    setRateRows(updated);
    setGeneratedSpintax(buildLocalSpintax(updated, customNote));
    showToast(`'${p.name}' আজকের রেট শিটে যোগ করা হয়েছে!`);
    setActiveSubTab('broadcast');
  };

  const handleAddAllCatalogToRates = () => {
    if (catalogProducts.length === 0) {
      showToast('ক্যাটালগে কোনো পণ্য নেই', 'error');
      return;
    }
    const allRows: RateRow[] = catalogProducts.map(p => {
      const parsed = parseRate(p.price);
      return {
        id: p.id,
        name: p.name,
        size: parsed.size,
        wholesaleRate: parsed.wholesale,
        retailRate: parsed.retail
      };
    });
    setRateRows(allRows);
    setGeneratedSpintax(buildLocalSpintax(allRows, customNote));
    showToast(`${allRows.length}টি মাছ দরপত্রে যোগ করা হয়েছে!`);
  };

  // Update Spintax template preview
  useEffect(() => {
    if (rateRows.length === 0) {
      setGeneratedSpintax('');
      return;
    }
    // Instant local preview
    setGeneratedSpintax(buildLocalSpintax(rateRows, customNote));

    // Async server verification
    const generatePreview = async () => {
      try {
        const res = await apiFetch('/api/v1/fish/rate-sheet/generate', {
          method: 'POST',
          body: JSON.stringify({ items: rateRows, customNote })
        });
        const data = await res.json();
        if (data?.success && data?.data?.template) {
          setGeneratedSpintax(data.data.template);
        }
      } catch (e) {
        // Fallback already populated locally
      }
    };
    generatePreview();
  }, [rateRows, customNote]);

  const handleUpdateRateRow = (idx: number, field: keyof RateRow, val: string) => {
    setRateRows(prev => {
      const copy = [...prev];
      copy[idx] = { ...copy[idx], [field]: val };
      return copy;
    });
  };

  const handleSaveRatesToCatalog = async () => {
    setIsSavingRates(true);
    try {
      const updates = rateRows
        .filter(r => typeof r.id === 'number')
        .map(r => ({ id: r.id, price: r.retailRate }));

      const res = await apiFetch('/api/v1/fish/catalog/rates', {
        method: 'PUT',
        body: JSON.stringify({ rates: updates })
      });
      const data = await res.json();
      if (data.success) {
        showToast('মাছের নতুন দর ক্যাটালগে সফলভাবে সেভ হয়েছে!');
        loadCatalog();
      } else {
        showToast(data.error || 'রেট সেভ করা যায়নি', 'error');
      }
    } catch (e: any) {
      showToast(e.message || 'নেটওয়ার্ক এরর', 'error');
    } finally {
      setIsSavingRates(false);
    }
  };

  const handleSaveAsCampaignTemplate = async () => {
    if (!generatedSpintax) return;
    setIsSavingTemplate(true);
    try {
      const res = await apiFetch('/api/v1/fish/rate-sheet/save-template', {
        method: 'POST',
        body: JSON.stringify({
          title: `আজকের মাছের দরপত্র (${new Date().toLocaleDateString('bn-BD')})`,
          content: generatedSpintax
        })
      });
      const data = await res.json();
      if (data.success) {
        showToast('টেমপ্লেট সফলভাবে ক্যাম্পেইন শিডিউলে যুক্ত হয়েছে!');
      } else {
        showToast(data.error || 'টেমপ্লেট সেভ হয়নি', 'error');
      }
    } catch (e: any) {
      showToast(e.message || 'এরর', 'error');
    } finally {
      setIsSavingTemplate(false);
    }
  };

  // =========================================================================
  // TAB 3: Hybrid Smart Order Builder & Direct OMS Integration
  // =========================================================================
  const [customerSearch, setCustomerSearch] = useState('');
  const [customerOptions, setCustomerOptions] = useState<CustomerOption[]>([]);
  const [isSearchingCust, setIsSearchingCust] = useState(false);
  const [selectedCustomer, setSelectedCustomer] = useState<CustomerOption | null>(null);

  const [orderCustomerName, setOrderCustomerName] = useState('');
  const [orderCustomerPhone, setOrderCustomerPhone] = useState('');
  const [orderShippingAddress, setOrderShippingAddress] = useState('');
  const [orderPreviousDue, setOrderPreviousDue] = useState('0');

  const [orderItems, setOrderItems] = useState<OrderItemRow[]>([
    {
      id: 'item-1',
      productId: null,
      name: 'পদ্মার চিতল মাছ (Chital Fish)',
      grossWeightKg: 4.0,
      pricePerKg: 950,
      cutStyle: 'steaks',
      customLossPct: 15,
      pricingBasis: 'gross',
      showCuttingOnMemo: true
    }
  ]);

  const [packagingType, setPackagingType] = useState<'none' | 'poly' | 'icebox' | 'thermal'>('thermal');
  const [packagingCharge, setPackagingCharge] = useState('120');
  const [deliveryCharge, setDeliveryCharge] = useState('100');
  const [discount, setDiscount] = useState('0');
  const [amountPaid, setAmountPaid] = useState('0');
  const [orderNotes, setOrderNotes] = useState('চাকা পাতলা করে কাটবেন। বরফ দিয়ে প্যাক করবেন।');

  const [calculatedSummary, setCalculatedSummary] = useState<any>(null);
  const [isCreatingOrder, setIsCreatingOrder] = useState(false);
  const [createdOrderResult, setCreatedOrderResult] = useState<any>(null);
  const [isSendingMemo, setIsSendingMemo] = useState(false);

  // Search customers on query change
  useEffect(() => {
    if (!customerSearch.trim() || customerSearch.length < 2) {
      setCustomerOptions([]);
      return;
    }
    const timer = setTimeout(async () => {
      setIsSearchingCust(true);
      try {
        const res = await apiFetch(`/api/v1/fish/customers/search?q=${encodeURIComponent(customerSearch)}`);
        const data = await res.json();
        if (data.success) {
          setCustomerOptions(data.data.customers || []);
        }
      } catch (e) {
        console.error('Customer search error', e);
      } finally {
        setIsSearchingCust(false);
      }
    }, 250);
    return () => clearTimeout(timer);
  }, [customerSearch]);

  const handleSelectCustomer = (c: CustomerOption) => {
    setSelectedCustomer(c);
    setOrderCustomerName(c.name || '');
    setOrderCustomerPhone(c.number || '');
    setOrderShippingAddress(c.address || '');
    setOrderPreviousDue(String(c.previous_due || '0'));
    setCustomerSearch('');
    setCustomerOptions([]);
  };

  // Recalculate order financials whenever items or charges change
  useEffect(() => {
    const calc = async () => {
      try {
        const res = await apiFetch('/api/v1/fish/calculate-hybrid', {
          method: 'POST',
          body: JSON.stringify({
            items: orderItems,
            packagingCharge,
            deliveryCharge,
            discount,
            previousDue: orderPreviousDue,
            amountPaid
          })
        });
        const data = await res.json();
        if (data.success) {
          setCalculatedSummary(data.data.calculation);
        }
      } catch (e) {
        console.error('Failed to calculate order', e);
      }
    };
    calc();
  }, [orderItems, packagingCharge, deliveryCharge, discount, orderPreviousDue, amountPaid]);

  // Fish Picker Modal State
  const [isSelectFishModalOpen, setIsSelectFishModalOpen] = useState(false);
  const [selectFishSearch, setSelectFishSearch] = useState('');
  const [targetReplaceIndex, setTargetReplaceIndex] = useState<number | null>(null);

  const handleOpenFishPicker = (replaceIndex: number | null = null) => {
    setTargetReplaceIndex(replaceIndex);
    setSelectFishSearch('');
    setIsSelectFishModalOpen(true);
  };

  const handleSelectProductForOrder = (product: CatalogProduct) => {
    const parsed = parseRate(product.price);
    const retailRate = parseInt(parsed.retail, 10) || 500;

    if (targetReplaceIndex !== null && orderItems[targetReplaceIndex]) {
      handleUpdateItem(targetReplaceIndex, {
        productId: product.id,
        name: product.name,
        pricePerKg: retailRate
      });
      setTargetReplaceIndex(null);
      showToast(`'${product.name}' নির্বাচন করা হয়েছে!`);
    } else {
      const newRow: OrderItemRow = {
        id: `item-${Date.now()}`,
        productId: product.id,
        name: product.name,
        grossWeightKg: 1.0,
        pricePerKg: retailRate,
        cutStyle: 'whole',
        customLossPct: 0,
        pricingBasis: 'gross',
        showCuttingOnMemo: true
      };
      setOrderItems(prev => [...prev, newRow]);
      showToast(`'${product.name}' অর্ডারে যুক্ত হয়েছে!`);
    }
    setIsSelectFishModalOpen(false);
    setSelectFishSearch('');
  };

  const handleAddCustomFishRow = () => {
    const newRow: OrderItemRow = {
      id: `item-${Date.now()}`,
      productId: null,
      name: 'কাস্টম মাছ (নাম পরিবর্তন করুন)',
      grossWeightKg: 1.0,
      pricePerKg: 500,
      cutStyle: 'whole',
      customLossPct: 0,
      pricingBasis: 'gross',
      showCuttingOnMemo: true
    };
    setOrderItems(prev => [...prev, newRow]);
    setIsSelectFishModalOpen(false);
    setSelectFishSearch('');
    showToast('নতুন কাস্টম মাছের সারি যুক্ত হয়েছে');
  };

  const handleAddProductDirectToOrder = (p: CatalogProduct) => {
    const parsed = parseRate(p.price);
    const newRow: OrderItemRow = {
      id: `item-${Date.now()}`,
      productId: p.id,
      name: p.name,
      grossWeightKg: 1.0,
      pricePerKg: parseInt(parsed.retail, 10) || 500,
      cutStyle: 'whole',
      customLossPct: 0,
      pricingBasis: 'gross',
      showCuttingOnMemo: true
    };
    setOrderItems(prev => [...prev, newRow]);
    showToast(`'${p.name}' সরাসরি অর্ডারে যোগ করা হয়েছে!`);
    setActiveSubTab('orders');
  };

  const handleRemoveOrderItem = (idx: number) => {
    if (orderItems.length <= 1) return;
    setOrderItems(prev => prev.filter((_, i) => i !== idx));
  };

  const handleUpdateItem = (idx: number, patch: Partial<OrderItemRow>) => {
    setOrderItems(prev => {
      const copy = [...prev];
      copy[idx] = { ...copy[idx], ...patch };
      return copy;
    });
  };

  const handlePackagingTypeChange = (type: 'none' | 'poly' | 'icebox' | 'thermal') => {
    setPackagingType(type);
    if (type === 'none') setPackagingCharge('0');
    if (type === 'poly') setPackagingCharge('30');
    if (type === 'icebox') setPackagingCharge('80');
    if (type === 'thermal') setPackagingCharge('120');
  };

  const handleCreateOMSOrder = async (sendWhatsAppNow: boolean = false) => {
    if (!orderCustomerPhone.trim()) {
      showToast('কাস্টমারের ফোন নম্বর প্রদান করুন', 'error');
      return;
    }
    setIsCreatingOrder(true);
    try {
      const res = await apiFetch('/api/v1/fish/orders/create', {
        method: 'POST',
        body: JSON.stringify({
          customerNumber: orderCustomerPhone.trim(),
          customerName: orderCustomerName.trim() || 'সম্মানিত ক্রেতা',
          shippingAddress: orderShippingAddress.trim(),
          items: orderItems,
          packagingCharge,
          deliveryCharge,
          discount,
          previousDue: orderPreviousDue,
          amountPaid,
          orderNotes,
          sendWhatsApp: sendWhatsAppNow
        })
      });
      const data = await res.json();
      if (data.success) {
        setCreatedOrderResult(data.data);
        showToast(`অর্ডার #${data.data.order.id} সফলভাবে OMS-এ সংরক্ষিত হয়েছে!`);
      } else {
        showToast(data.error || 'অর্ডার তৈরি ব্যর্থ হয়েছে', 'error');
      }
    } catch (e: any) {
      showToast(e.message || 'এরর হয়েছে', 'error');
    } finally {
      setIsCreatingOrder(false);
    }
  };

  const handleSendWhatsAppMemoDirect = async () => {
    if (!createdOrderResult?.memoText || !orderCustomerPhone) return;
    setIsSendingMemo(true);
    try {
      const res = await apiFetch('/api/v1/fish/orders/send-memo', {
        method: 'POST',
        body: JSON.stringify({
          phone: orderCustomerPhone,
          memoText: createdOrderResult.memoText
        })
      });
      const data = await res.json();
      if (data.success) {
        showToast('হোয়াটসঅ্যাপ মেমো সফলভাবে গ্রাহককে পাঠানো হয়েছে!');
      } else {
        showToast(data.error || 'মেমো পাঠানো যায়নি', 'error');
      }
    } catch (e: any) {
      showToast(e.message || 'এরর', 'error');
    } finally {
      setIsSendingMemo(false);
    }
  };

  // =========================================================================
  // TAB 4: Due Ledger & 1-Click Collection
  // =========================================================================
  const [dueCustomers, setDueCustomers] = useState<DueCustomer[]>([]);
  const [totalOutstanding, setTotalOutstanding] = useState(0);
  const [isLoadingDues, setIsLoadingDues] = useState(false);
  const [sendingReminderId, setSendingReminderId] = useState<number | null>(null);

  const loadDues = async () => {
    setIsLoadingDues(true);
    try {
      const res = await apiFetch('/api/v1/fish/dues?minDue=10');
      const data = await res.json();
      if (data.success) {
        setDueCustomers(data.data.customers || []);
        setTotalOutstanding(data.data.totalOutstandingDue || 0);
      }
    } catch (e) {
      console.error('Failed to load dues', e);
    } finally {
      setIsLoadingDues(false);
    }
  };

  useEffect(() => {
    if (activeSubTab === 'dues') {
      loadDues();
    }
  }, [activeSubTab]);

  const handleSendPaymentReminder = async (c: DueCustomer) => {
    setSendingReminderId(c.id);
    try {
      const res = await apiFetch('/api/v1/fish/dues/send-reminder', {
        method: 'POST',
        body: JSON.stringify({
          phone: c.number,
          customerName: c.name,
          dueAmount: c.previous_due,
          customNote: 'পূর্বের কেনা মাছের অবশিষ্ট বকেয়া পরিশোধের জন্য অনুরোধ করা হলো।'
        })
      });
      const data = await res.json();
      if (data.success) {
        showToast(`${c.name}-কে সফলভাবে বকেয়ার তাগাদা পাঠানো হয়েছে!`);
      } else {
        showToast(data.error || 'মেসেজ পাঠানো যায়নি', 'error');
      }
    } catch (e: any) {
      showToast(e.message || 'এরর', 'error');
    } finally {
      setSendingReminderId(null);
    }
  };

  // Filtered Catalog
  const filteredCatalog = catalogProducts.filter(p => 
    !catalogSearch.trim() || p.name.toLowerCase().includes(catalogSearch.toLowerCase())
  );

  return (
    <div className="p-4 sm:p-6 space-y-6 max-w-7xl mx-auto font-sans text-slate-100">
      
      {/* Toast Notification */}
      {toastMessage && (
        <div className={`fixed bottom-6 right-6 z-50 px-4 py-3 rounded-xl shadow-2xl flex items-center gap-3 text-sm font-medium transition-all ${
          toastMessage.type === 'error' ? 'bg-rose-500 text-white' : 'bg-emerald-500 text-white'
        }`}>
          {toastMessage.type === 'error' ? <AlertCircle className="w-5 h-5" /> : <CheckCircle2 className="w-5 h-5" />}
          <span>{toastMessage.text}</span>
        </div>
      )}

      {/* Add Fish Modal */}
      {showAddProductModal && (
        <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-3xl p-6 max-w-md w-full shadow-2xl space-y-5">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-white flex items-center gap-2">
                <Fish className="w-5 h-5 text-emerald-400" />
                <span>ক্যাটালগে নতুন মাছ যোগ করুন</span>
              </h3>
              <button 
                onClick={() => setShowAddProductModal(false)}
                className="text-slate-500 hover:text-white cursor-pointer"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleAddFishToCatalog} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-300 mb-1">মাছের নাম *</label>
                <input
                  type="text"
                  value={newFishName}
                  onChange={(e) => setNewFishName(e.target.value)}
                  placeholder="যেমন: চাঁদপুরের পদ্মার ইলিশ"
                  required
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-sm text-white focus:outline-none focus:ring-1 focus:ring-emerald-500"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">কেজি দর (টাকা) *</label>
                  <input
                    type="text"
                    value={newFishPrice}
                    onChange={(e) => setNewFishPrice(e.target.value)}
                    placeholder="যেমন: 1200"
                    required
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-sm text-white focus:outline-none"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-slate-300 mb-1">স্টক (কেজি)</label>
                  <input
                    type="number"
                    value={newFishStock}
                    onChange={(e) => setNewFishStock(e.target.value)}
                    placeholder="20"
                    className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-sm text-white focus:outline-none"
                  />
                </div>
              </div>

              <div className="pt-2 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowAddProductModal(false)}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-xs font-medium cursor-pointer"
                >
                  বাতিল
                </button>
                <button
                  type="submit"
                  disabled={isAddingFish}
                  className="px-5 py-2 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold rounded-xl text-xs flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Plus className="w-4 h-4" />
                  <span>{isAddingFish ? 'যোগ হচ্ছে...' : 'ক্যাটালগে সেভ করুন'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Header Banner */}
      <div className="relative overflow-hidden rounded-3xl bg-gradient-to-r from-slate-900 via-emerald-950/40 to-slate-900 border border-slate-800 p-6 sm:p-8 shadow-xl">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div className="flex items-center gap-4">
            <div className="w-14 h-14 rounded-2xl bg-gradient-to-tr from-emerald-500 to-teal-400 p-0.5 shadow-lg shadow-emerald-500/20">
              <div className="w-full h-full bg-slate-950 rounded-[14px] flex items-center justify-center">
                <Fish className="w-7 h-7 text-emerald-400" />
              </div>
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-white">মাছের ব্যবসা কমান্ড সেন্টার</h1>
                <span className="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                  Two-Way Dynamic Bridge Active
                </span>
              </div>
              <p className="text-sm text-slate-400 mt-1">
                লাইভ ক্যাটালগ • দৈনিক বাজার দর ব্রডকাস্ট • হাইব্রিড কাটিং ও ড্রেসিং অর্ডার • সরাসরি OMS ইনভয়েস ও রিয়েল-টাইম বাকির খাতা
              </p>
            </div>
          </div>

          {/* Quick Metrics */}
          <div className="flex items-center gap-3">
            <div className="px-4 py-2 rounded-xl bg-slate-950/60 border border-slate-800 text-right">
              <div className="text-[11px] text-slate-400 uppercase tracking-wider">ক্যাটালগে সক্রিয় মাছ</div>
              <div className="text-lg font-bold text-emerald-400">{catalogProducts.length} টি আইটেম</div>
            </div>
          </div>
        </div>

        {/* 4 Distinct Sub-Tabs Navigation */}
        <div className="flex items-center gap-2 mt-6 border-t border-slate-800/80 pt-4 overflow-x-auto">
          <button
            onClick={() => setActiveSubTab('catalog')}
            className={`px-4 py-2.5 rounded-xl text-sm font-medium flex items-center gap-2 transition-all cursor-pointer whitespace-nowrap ${
              activeSubTab === 'catalog'
                ? 'bg-emerald-500 text-slate-950 font-bold shadow-lg shadow-emerald-500/20'
                : 'bg-slate-800/40 hover:bg-slate-800 text-slate-400 hover:text-white'
            }`}
          >
            <Boxes className="w-4 h-4" />
            <span>১. মাছের প্রোডাক্ট ক্যাটালগ ({catalogProducts.length})</span>
          </button>

          <button
            onClick={() => setActiveSubTab('broadcast')}
            className={`px-4 py-2.5 rounded-xl text-sm font-medium flex items-center gap-2 transition-all cursor-pointer whitespace-nowrap ${
              activeSubTab === 'broadcast'
                ? 'bg-emerald-500 text-slate-950 font-bold shadow-lg shadow-emerald-500/20'
                : 'bg-slate-800/40 hover:bg-slate-800 text-slate-400 hover:text-white'
            }`}
          >
            <Send className="w-4 h-4" />
            <span>২. দৈনিক বাজার দর ও ব্রডকাস্ট</span>
          </button>

          <button
            onClick={() => setActiveSubTab('orders')}
            className={`px-4 py-2.5 rounded-xl text-sm font-medium flex items-center gap-2 transition-all cursor-pointer whitespace-nowrap ${
              activeSubTab === 'orders'
                ? 'bg-emerald-500 text-slate-950 font-bold shadow-lg shadow-emerald-500/20'
                : 'bg-slate-800/40 hover:bg-slate-800 text-slate-400 hover:text-white'
            }`}
          >
            <Scale className="w-4 h-4" />
            <span>৩. হাইব্রিড স্মার্ট অর্ডার বিল্ডার (Direct OMS)</span>
          </button>

          <button
            onClick={() => setActiveSubTab('dues')}
            className={`px-4 py-2.5 rounded-xl text-sm font-medium flex items-center gap-2 transition-all cursor-pointer whitespace-nowrap ${
              activeSubTab === 'dues'
                ? 'bg-emerald-500 text-slate-950 font-bold shadow-lg shadow-emerald-500/20'
                : 'bg-slate-800/40 hover:bg-slate-800 text-slate-400 hover:text-white'
            }`}
          >
            <BookOpen className="w-4 h-4" />
            <span>৪. বাকির খাতা ও ১-ক্লিক তাগাদা</span>
          </button>
        </div>
      </div>

      {/* ===================================================================== */}
      {/* TAB 1: Live Fish Product Catalog Explorer (The Visible Catalog)       */}
      {/* ===================================================================== */}
      {activeSubTab === 'catalog' && (
        <div className="bg-slate-900/60 border border-slate-800 rounded-3xl p-5 sm:p-6 space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h3 className="text-lg font-bold text-white flex items-center gap-2">
                <Boxes className="w-5 h-5 text-emerald-400" />
                <span>মাছের প্রোডাক্ট ক্যাটালগ ও ইনভেন্টরি (Live Catalog)</span>
              </h3>
              <p className="text-xs text-slate-400 mt-0.5">
                পোস্টগ্রেএসকিউএল ডাটাবেজে সংরক্ষিত মাছের তালিকা। এখান থেকে যেকোনো মাছ ১-ক্লিকে আজকের দরপত্রে যুক্ত করতে পারেন।
              </p>
            </div>

            <div className="flex items-center gap-3">
              <div className="relative">
                <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={catalogSearch}
                  onChange={(e) => setCatalogSearch(e.target.value)}
                  placeholder="মাছের নাম খুঁজুন..."
                  className="pl-9 pr-3 py-2 bg-slate-950/80 border border-slate-800 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none"
                />
              </div>

              <button
                onClick={() => setShowAddProductModal(true)}
                className="px-4 py-2 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold rounded-xl text-xs flex items-center gap-1.5 shadow-lg shadow-emerald-500/20 transition-all cursor-pointer whitespace-nowrap"
              >
                <Plus className="w-4 h-4" />
                <span>নতুন মাছ যোগ করুন</span>
              </button>
            </div>
          </div>

          {/* Product Cards Grid */}
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4">
            {filteredCatalog.map(p => {
              const parsed = parseRate(p.price);
              const isAddedToRate = rateRows.some(r => r.id === p.id);

              return (
                <div 
                  key={p.id}
                  className="p-4 bg-slate-950/70 border border-slate-800/90 hover:border-emerald-500/50 rounded-2xl space-y-3 transition-all flex flex-col justify-between group"
                >
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <div className="w-10 h-10 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center">
                        <Fish className="w-5 h-5 text-emerald-400 group-hover:scale-110 transition-transform" />
                      </div>
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                        p.stock_quantity > 0 ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20' : 'bg-rose-500/10 text-rose-400'
                      }`}>
                        {p.stock_quantity > 0 ? `স্টক: ${p.stock_quantity} কেজি` : 'স্টক শেষ'}
                      </span>
                    </div>

                    <div>
                      <h4 className="font-bold text-sm text-white leading-snug line-clamp-1">{p.name}</h4>
                      <div className="text-[11px] text-slate-400 mt-0.5">{parsed.size}</div>
                    </div>

                    <div className="pt-2 border-t border-slate-900 flex items-baseline justify-between">
                      <span className="text-[11px] text-slate-500">বিক্রয় দর:</span>
                      <span className="text-base font-bold text-emerald-400 font-mono">
                        ৳{parsed.retail} <span className="text-[10px] font-normal text-slate-400">/কেজি</span>
                      </span>
                    </div>
                  </div>

                  <div className="pt-2 border-t border-slate-900/80 flex items-center gap-1.5">
                    <button
                      onClick={() => handleAddProductToRateSheet(p)}
                      className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-semibold flex items-center justify-center gap-1 transition-all cursor-pointer ${
                        isAddedToRate 
                          ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                          : 'bg-slate-800 hover:bg-emerald-500 hover:text-slate-950 text-slate-300'
                      }`}
                    >
                      {isAddedToRate ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Plus className="w-3.5 h-3.5" />}
                      <span>{isAddedToRate ? 'দরপত্রে আছে' : 'দরপত্রে'}</span>
                    </button>

                    <button
                      onClick={() => handleAddProductDirectToOrder(p)}
                      className="px-2.5 py-1.5 bg-teal-500/10 hover:bg-teal-500/20 text-teal-400 border border-teal-500/30 rounded-lg text-xs font-semibold flex items-center gap-1 transition-all cursor-pointer"
                      title="এই মাছটি দিয়ে সরাসরি অর্ডার শুরু করুন"
                    >
                      <ShoppingCart className="w-3.5 h-3.5" />
                      <span>অর্ডারে</span>
                    </button>

                    <button
                      onClick={() => handleDeleteFishFromCatalog(p.id, p.name)}
                      className="p-1.5 text-slate-600 hover:text-rose-400 hover:bg-slate-900 rounded-lg transition-colors cursor-pointer"
                      title="মুছে ফেলুন"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {isLoadingCatalog && (
            <div className="py-16 text-center text-slate-400 space-y-3">
              <RefreshCw className="w-8 h-8 mx-auto text-emerald-400 animate-spin" />
              <p className="text-sm">ডাটাবেজ থেকে তাজা মাছের ইনভেন্টরি লোড হচ্ছে...</p>
            </div>
          )}

          {filteredCatalog.length === 0 && !isLoadingCatalog && (
            <div className="py-12 text-center text-slate-500 space-y-3">
              <Fish className="w-10 h-10 mx-auto text-slate-700" />
              <p className="text-sm">কোনো মাছ পাওয়া যায়নি। উপরে 'নতুন মাছ যোগ করুন' বাটনে ক্লিক করে পণ্য যুক্ত করুন।</p>
            </div>
          )}
        </div>
      )}

      {/* ===================================================================== */}
      {/* TAB 2: Live Daily Rate Sheet & 1-Click Broadcast                       */}
      {/* ===================================================================== */}
      {activeSubTab === 'broadcast' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Rate Sheet Editor */}
          <div className="lg:col-span-7 bg-slate-900/60 border border-slate-800 rounded-3xl p-5 sm:p-6 space-y-5">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-lg font-bold text-white flex items-center gap-2">
                  <Send className="w-5 h-5 text-emerald-400" />
                  <span>আজকের বাজার দরপত্র প্রস্তুতকারক</span>
                </h3>
                <p className="text-xs text-slate-400 mt-0.5">
                  ক্যাটালগের নির্বাচিত মাছগুলোর আজকের পাইকারি ও খুচরা দর নির্ধারণ করে ব্রডকাস্ট করুন।
                </p>
              </div>

              <button
                onClick={handleSaveRatesToCatalog}
                disabled={isSavingRates}
                className="px-3.5 py-2 bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 text-emerald-400 text-xs font-semibold rounded-xl flex items-center gap-1.5 transition-all cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isSavingRates ? 'animate-spin' : ''}`} />
                <span>ক্যাটালগে রেট সেভ করুন</span>
              </button>
            </div>

            {/* Rates Table */}
            <div className="space-y-2.5 max-h-[380px] overflow-y-auto pr-1">
              {rateRows.length === 0 ? (
                <div className="py-10 text-center text-slate-500 border border-dashed border-slate-800 rounded-2xl p-5 space-y-3">
                  <Fish className="w-8 h-8 mx-auto text-slate-600" />
                  <p className="text-xs">দরপত্রে এখনো কোনো মাছ যুক্ত করা হয়নি।</p>
                  <button
                    onClick={handleAddAllCatalogToRates}
                    className="px-4 py-2 bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 text-emerald-400 text-xs font-semibold rounded-xl inline-flex items-center gap-1.5 transition-all cursor-pointer"
                  >
                    <Plus className="w-4 h-4" />
                    <span>ক্যাটালগের সব মাছ দরপত্রে যোগ করুন</span>
                  </button>
                </div>
              ) : (
                rateRows.map((row, idx) => (
                  <div key={row.id} className="p-3 bg-slate-950/50 border border-slate-800/80 rounded-2xl grid grid-cols-12 gap-2.5 items-center">
                    <div className="col-span-5">
                      <input
                        type="text"
                        value={row.name}
                        onChange={(e) => handleUpdateRateRow(idx, 'name', e.target.value)}
                        placeholder="মাছের নাম"
                        className="w-full bg-transparent text-sm font-medium text-white focus:outline-none"
                      />
                      <input
                        type="text"
                        value={row.size}
                        onChange={(e) => handleUpdateRateRow(idx, 'size', e.target.value)}
                        placeholder="সাইজ / গ্রেড"
                        className="w-full bg-transparent text-xs text-slate-400 focus:outline-none"
                      />
                    </div>

                    <div className="col-span-3">
                      <label className="block text-[10px] text-slate-500 uppercase">পাইকারি (টাকা)</label>
                      <input
                        type="number"
                        value={row.wholesaleRate}
                        onChange={(e) => handleUpdateRateRow(idx, 'wholesaleRate', e.target.value)}
                        className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2 py-1 text-xs text-emerald-400 font-mono focus:outline-none"
                      />
                    </div>

                    <div className="col-span-3">
                      <label className="block text-[10px] text-slate-500 uppercase">খুচরা (টাকা)</label>
                      <input
                        type="number"
                        value={row.retailRate}
                        onChange={(e) => handleUpdateRateRow(idx, 'retailRate', e.target.value)}
                        className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2 py-1 text-xs text-white font-mono focus:outline-none"
                      />
                    </div>

                    <div className="col-span-1 flex justify-end">
                      <button
                        onClick={() => setRateRows(prev => prev.filter((_, i) => i !== idx))}
                        className="text-slate-600 hover:text-rose-400 transition-colors cursor-pointer"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            {/* Custom Notice */}
            <div>
              <label className="block text-xs font-medium text-slate-300 mb-1.5">
                বিশেষ বিজ্ঞপ্তি / ব্রডকাস্ট নোট
              </label>
              <textarea
                value={customNote}
                onChange={(e) => setCustomNote(e.target.value)}
                rows={2}
                className="w-full px-3 py-2 bg-slate-950/60 border border-slate-800 rounded-xl text-xs text-slate-200 focus:outline-none focus:ring-1 focus:ring-emerald-500"
              />
            </div>
          </div>

          {/* WhatsApp Anti-ban Spintax Preview */}
          <div className="lg:col-span-5 bg-slate-900/60 border border-slate-800 rounded-3xl p-5 sm:p-6 flex flex-col justify-between space-y-4">
            <div>
              <div className="flex items-center justify-between mb-3">
                <h4 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-emerald-400" />
                  <span>অ্যান্টি-ব্যান Spintax লাইভ প্রিভিউ</span>
                </h4>
                <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                  হোয়াটসঅ্যাপ ফরম্যাট
                </span>
              </div>

              <div className="p-4 bg-slate-950/80 border border-slate-800/90 rounded-2xl text-xs text-slate-300 whitespace-pre-wrap font-mono max-h-[360px] overflow-y-auto leading-relaxed">
                {generatedSpintax || (
                  <span className="text-slate-500 italic block py-6 text-center">
                    দরপত্রে মাছ যোগ করুন। এখানে স্বয়ংক্রিয়ভাবে অ্যান্টি-ব্যান স্পিনট্যাক্স প্রিভিউ তৈরি হবে।
                  </span>
                )}
              </div>
            </div>

            {/* Actions */}
            <div className="flex items-center gap-3 pt-2 border-t border-slate-800/80">
              <button
                onClick={() => {
                  navigator.clipboard.writeText(generatedSpintax);
                  setIsCopiedTemplate(true);
                  setTimeout(() => setIsCopiedTemplate(false), 2000);
                  showToast('টেমপ্লেট ক্লিপবোর্ডে কপি করা হয়েছে!');
                }}
                className="flex-1 py-2.5 px-3 bg-slate-800 hover:bg-slate-700 text-white rounded-xl text-xs font-semibold flex items-center justify-center gap-2 transition-all cursor-pointer"
              >
                {isCopiedTemplate ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
                <span>{isCopiedTemplate ? 'কপি হয়েছে' : 'কপি করুন'}</span>
              </button>

              <button
                onClick={handleSaveAsCampaignTemplate}
                disabled={isSavingTemplate}
                className="flex-1 py-2.5 px-3 bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-400 hover:to-teal-400 text-slate-950 font-bold rounded-xl text-xs flex items-center justify-center gap-2 shadow-lg shadow-emerald-500/20 transition-all cursor-pointer disabled:opacity-50"
              >
                <Send className="w-4 h-4" />
                <span>{isSavingTemplate ? 'সেভ হচ্ছে...' : 'ক্যাম্পেইনে পাঠান'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* TAB 3: Hybrid Smart Order Builder & Direct OMS Integration            */}
      {/* ===================================================================== */}
      {activeSubTab === 'orders' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          
          {/* Order Details Form */}
          <div className="lg:col-span-7 space-y-6">
            
            {/* 1. Customer Selection Card */}
            <div className="bg-slate-900/60 border border-slate-800 rounded-3xl p-5 sm:p-6 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-semibold text-white flex items-center gap-2">
                  <Users className="w-4 h-4 text-emerald-400" />
                  <span>গ্রাহক নির্বাচন ও ঠিকানা</span>
                </h3>
                {selectedCustomer && (
                  <button 
                    onClick={() => {
                      setSelectedCustomer(null);
                      setOrderCustomerName('');
                      setOrderCustomerPhone('');
                      setOrderShippingAddress('');
                      setOrderPreviousDue('0');
                    }}
                    className="text-xs text-rose-400 hover:underline cursor-pointer"
                  >
                    নতুন গ্রাহক লিখুন
                  </button>
                )}
              </div>

              {/* Autocomplete Input */}
              <div className="relative">
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={customerSearch}
                    onChange={(e) => setCustomerSearch(e.target.value)}
                    placeholder="নাম বা মোবাইল নম্বর দিয়ে গ্রাহক খুঁজুন (যেমন: 017...)"
                    className="w-full pl-10 pr-4 py-2.5 bg-slate-950/70 border border-slate-800 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                  />
                  {isSearchingCust && (
                    <RefreshCw className="w-4 h-4 text-emerald-400 animate-spin absolute right-3.5 top-1/2 -translate-y-1/2" />
                  )}
                </div>

                {/* Dropdown Results */}
                {customerOptions.length > 0 && (
                  <div className="absolute top-full left-0 right-0 mt-1 bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl z-30 max-h-48 overflow-y-auto divide-y divide-slate-800/60">
                    {customerOptions.map(c => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => handleSelectCustomer(c)}
                        className="w-full px-4 py-2.5 text-left hover:bg-slate-800/60 flex items-center justify-between text-xs transition-colors cursor-pointer"
                      >
                        <div>
                          <div className="font-semibold text-white">{c.name}</div>
                          <div className="text-[11px] text-slate-400">{c.number} • {c.address || 'কোনো ঠিকানা নেই'}</div>
                        </div>
                        {parseFloat(String(c.previous_due)) > 0 && (
                          <span className="px-2 py-0.5 rounded-full bg-rose-500/10 text-rose-400 font-semibold text-[10px]">
                            বকেয়া: ৳{c.previous_due}
                          </span>
                        )}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Customer Fields */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">গ্রাহকের নাম</label>
                  <input
                    type="text"
                    value={orderCustomerName}
                    onChange={(e) => setOrderCustomerName(e.target.value)}
                    placeholder="যেমন: হাসান মাহমুদ"
                    className="w-full px-3 py-2 bg-slate-950/60 border border-slate-800 rounded-xl text-xs text-white focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[11px] text-slate-400 mb-1">হোয়াটসঅ্যাপ / মোবাইল নম্বর *</label>
                  <input
                    type="text"
                    value={orderCustomerPhone}
                    onChange={(e) => setOrderCustomerPhone(e.target.value)}
                    placeholder="017XXXXXXXX"
                    className="w-full px-3 py-2 bg-slate-950/60 border border-slate-800 rounded-xl text-xs text-white focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[11px] text-slate-400 mb-1">ডেলিভারি ঠিকানা</label>
                <input
                  type="text"
                  value={orderShippingAddress}
                  onChange={(e) => setOrderShippingAddress(e.target.value)}
                  placeholder="বাড়ি নং, রোড, এলাকা, জেলা"
                  className="w-full px-3 py-2 bg-slate-950/60 border border-slate-800 rounded-xl text-xs text-white focus:outline-none"
                />
              </div>
            </div>

            {/* 2. Hybrid Item Builder */}
            <div className="bg-slate-900/60 border border-slate-800 rounded-3xl p-5 sm:p-6 space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-base font-semibold text-white flex items-center gap-2">
                    <Scale className="w-4 h-4 text-emerald-400" />
                    <span>মাছের তালিকা ও হাইব্রিড কাটিং নির্বাচন</span>
                  </h3>
                  <p className="text-xs text-slate-400 mt-0.5">
                    প্রতিটি আইটেমে আস্ত মাছ অথবা কাটিং ও নিট ওজন আলাদাভাবে নির্ধারণ করতে পারেন।
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => handleOpenFishPicker(null)}
                  className="px-3.5 py-2 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs rounded-xl flex items-center gap-1.5 shadow-lg shadow-emerald-500/20 transition-all cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  <span>মাছ যোগ করুন</span>
                </button>
              </div>

              {/* Items List */}
              <div className="space-y-4">
                {orderItems.length === 0 ? (
                  <div className="py-10 text-center text-slate-500 border border-dashed border-slate-800 rounded-2xl p-5 space-y-3">
                    <Fish className="w-8 h-8 mx-auto text-slate-600" />
                    <p className="text-xs">অর্ডারে এখনো কোনো মাছ যুক্ত করা হয়নি।</p>
                    <button
                      type="button"
                      onClick={() => handleOpenFishPicker(null)}
                      className="px-4 py-2 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-xs rounded-xl inline-flex items-center gap-1.5 shadow-lg shadow-emerald-500/20 transition-all cursor-pointer"
                    >
                      <Plus className="w-4 h-4" />
                      <span>ক্যাটালগ থেকে মাছ নির্বাচন করুন</span>
                    </button>
                  </div>
                ) : (
                  orderItems.map((item, idx) => {
                    const lossPct = item.cutStyle === 'custom' 
                      ? (item.customLossPct || 0) 
                      : (CUT_STYLES.find(cs => cs.id === item.cutStyle)?.loss || 0);
                    const estimatedNetWeight = Math.max(0, item.grossWeightKg * (1 - (lossPct / 100)));
                    const billableWeight = item.pricingBasis === 'net' ? estimatedNetWeight : item.grossWeightKg;
                    const rowTotal = Math.round(billableWeight * (item.pricePerKg || 0));

                    return (
                      <div key={item.id} className="p-4 bg-slate-950/60 border border-slate-800 rounded-2xl space-y-3 relative">
                        <div className="flex items-center justify-between gap-3">
                          <div className="flex-1">
                            <div className="flex items-center justify-between mb-1">
                              <label className="block text-[10px] text-slate-500 uppercase">মাছের নাম / পণ্য</label>
                              <button
                                type="button"
                                onClick={() => handleOpenFishPicker(idx)}
                                className="text-[11px] text-emerald-400 hover:text-emerald-300 flex items-center gap-1 hover:underline cursor-pointer"
                              >
                                <RefreshCw className="w-3 h-3" />
                                <span>ক্যাটালগ থেকে পরিবর্তন</span>
                              </button>
                            </div>
                            <input
                              type="text"
                              value={item.name}
                              onChange={(e) => handleUpdateItem(idx, { name: e.target.value })}
                              className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2.5 py-1.5 text-sm font-semibold text-white focus:outline-none focus:border-emerald-500"
                            />
                          </div>

                          <button
                            type="button"
                            onClick={() => handleRemoveOrderItem(idx)}
                            className="text-slate-600 hover:text-rose-400 p-1.5 hover:bg-slate-900 rounded-lg transition-colors cursor-pointer mt-4"
                            title="এই মাছটি অর্ডার থেকে বাদ দিন"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>

                        {/* Weight, Rate, Total Price, and Cut Style */}
                        <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end">
                          <div className="sm:col-span-3">
                            <label className="block text-[10px] text-slate-400 mb-1">গ্রস ওজন (কেজি)</label>
                            <input
                              type="number"
                              step="0.1"
                              value={item.grossWeightKg}
                              onChange={(e) => handleUpdateItem(idx, { grossWeightKg: parseFloat(e.target.value) || 0 })}
                              className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs text-white"
                            />
                          </div>

                          <div className="sm:col-span-3">
                            <label className="block text-[10px] text-slate-400 mb-1">দর (টাকা/কেজি)</label>
                            <input
                              type="number"
                              value={item.pricePerKg}
                              onChange={(e) => handleUpdateItem(idx, { pricePerKg: parseFloat(e.target.value) || 0 })}
                              className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs text-white font-mono"
                            />
                          </div>

                          <div className="sm:col-span-3">
                            <label className="block text-[10px] text-slate-400 mb-1">মোট দাম (টাকা)</label>
                            <div className="w-full px-2.5 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs text-emerald-400 font-bold font-mono">
                              ৳{rowTotal.toLocaleString()}
                            </div>
                          </div>

                          <div className="sm:col-span-3">
                            <label className="block text-[10px] text-slate-400 mb-1">কাটিং স্টাইল</label>
                            <select
                              value={item.cutStyle}
                              onChange={(e) => handleUpdateItem(idx, { cutStyle: e.target.value as any })}
                              className="w-full px-2 py-1.5 bg-slate-900 border border-slate-800 rounded-lg text-xs text-emerald-400 font-medium focus:outline-none"
                            >
                              {CUT_STYLES.map(cs => (
                                <option key={cs.id} value={cs.id}>
                                  {cs.label} {cs.loss > 0 ? `(~${cs.loss}% লস)` : ''}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>

                    {/* Hybrid Adaptive Controls */}
                    {item.cutStyle !== 'whole' && (
                      <div className="pt-2 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-3 text-xs bg-slate-900/40 p-2.5 rounded-xl">
                        {/* Pricing Basis */}
                        <div className="flex items-center gap-2">
                          <span className="text-slate-400 text-[11px]">বিলিং ভিত্তি:</span>
                          <label className="inline-flex items-center gap-1 cursor-pointer text-slate-300">
                            <input
                              type="radio"
                              name={`pricing-${item.id}`}
                              checked={item.pricingBasis === 'gross'}
                              onChange={() => handleUpdateItem(idx, { pricingBasis: 'gross' })}
                              className="w-3.5 h-3.5 text-emerald-500"
                            />
                            <span>গ্রস ওজনে দাম (Standard)</span>
                          </label>

                          <label className="inline-flex items-center gap-1 cursor-pointer text-slate-300 ml-2">
                            <input
                              type="radio"
                              name={`pricing-${item.id}`}
                              checked={item.pricingBasis === 'net'}
                              onChange={() => handleUpdateItem(idx, { pricingBasis: 'net' })}
                              className="w-3.5 h-3.5 text-emerald-500"
                            />
                            <span>নিট ওজনে দাম</span>
                          </label>
                        </div>

                        {/* Transparency Toggle */}
                        <label className="inline-flex items-center gap-1.5 cursor-pointer text-slate-300">
                          <input
                            type="checkbox"
                            checked={item.showCuttingOnMemo}
                            onChange={(e) => handleUpdateItem(idx, { showCuttingOnMemo: e.target.checked })}
                            className="w-3.5 h-3.5 text-emerald-500 rounded"
                          />
                          <span className="text-[11px]">মেমোতে কাটিংয়ের বিবরণ দেখান</span>
                        </label>
                      </div>
                    )}
                  </div>
                );
              })
            )}
            </div>

              {/* 3. Additional Charges */}
              <div className="pt-4 border-t border-slate-800 grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <div>
                  <label className="block text-slate-400 text-[11px] mb-1">প্যাকেজিং (আইসবক্স)</label>
                  <select
                    value={packagingType}
                    onChange={(e) => handlePackagingTypeChange(e.target.value as any)}
                    className="w-full px-2 py-1.5 bg-slate-950 border border-slate-800 rounded-lg text-white"
                  >
                    <option value="none">কোনো চার্জ নেই (৳0)</option>
                    <option value="poly">পলি ব্যাগ প্যাক (৳30)</option>
                    <option value="icebox">নরমাল আইসবক্স (৳80)</option>
                    <option value="thermal">থার্মোকল আইসবক্স (৳120)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-slate-400 text-[11px] mb-1">ডেলিভারি চার্জ (টাকা)</label>
                  <input
                    type="number"
                    value={deliveryCharge}
                    onChange={(e) => setDeliveryCharge(e.target.value)}
                    className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-800 rounded-lg text-white"
                  />
                </div>

                <div>
                  <label className="block text-slate-400 text-[11px] mb-1">ছাড় / ডিসকাউন্ট (টাকা)</label>
                  <input
                    type="number"
                    value={discount}
                    onChange={(e) => setDiscount(e.target.value)}
                    className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-800 rounded-lg text-white"
                  />
                </div>

                <div>
                  <label className="block text-slate-400 text-[11px] mb-1">অগ্রিম জমা (টাকা)</label>
                  <input
                    type="number"
                    value={amountPaid}
                    onChange={(e) => setAmountPaid(e.target.value)}
                    className="w-full px-2.5 py-1.5 bg-slate-950 border border-slate-800 rounded-lg text-white"
                  />
                </div>
              </div>

              <div>
                <label className="block text-slate-400 text-[11px] mb-1">অর্ডার নোট / কাটিং নির্দেশনা</label>
                <input
                  type="text"
                  value={orderNotes}
                  onChange={(e) => setOrderNotes(e.target.value)}
                  placeholder="যেমন: মাথার অংশ আলাদা করবেন, বরফ বেশি দেবেন"
                  className="w-full px-3 py-2 bg-slate-950 border border-slate-800 rounded-xl text-xs text-white"
                />
              </div>

            </div>
          </div>

          {/* Live Order Summary & Real-time Memo Preview */}
          <div className="lg:col-span-5 space-y-6">
            
            {/* Bill Summary Card */}
            <div className="bg-slate-900/60 border border-slate-800 rounded-3xl p-5 sm:p-6 space-y-4">
              <h3 className="text-base font-semibold text-white flex items-center justify-between">
                <span className="flex items-center gap-2">
                  <Receipt className="w-4 h-4 text-emerald-400" />
                  <span>বিল সারাংশ (Live Summary)</span>
                </span>
                {calculatedSummary && (
                  <span className="text-xs px-2.5 py-0.5 rounded-full bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 font-mono">
                    মোট মাছ: {calculatedSummary.items?.reduce((a: number, c: any) => a + c.grossWeightKg, 0).toFixed(1)} কেজি
                  </span>
                )}
              </h3>

              {calculatedSummary ? (
                <div className="space-y-2.5 text-xs">
                  <div className="flex justify-between py-1 text-slate-300">
                    <span>মাছের সাবটোটাল:</span>
                    <span className="font-semibold text-white">৳{calculatedSummary.subtotal?.toLocaleString()}</span>
                  </div>

                  {calculatedSummary.packagingCharge > 0 && (
                    <div className="flex justify-between py-1 text-slate-300">
                      <span>আইসবক্স প্যাকেজিং:</span>
                      <span className="font-semibold text-white">৳{calculatedSummary.packagingCharge?.toLocaleString()}</span>
                    </div>
                  )}

                  {calculatedSummary.deliveryCharge > 0 && (
                    <div className="flex justify-between py-1 text-slate-300">
                      <span>ডেলিভারি চার্জ:</span>
                      <span className="font-semibold text-white">৳{calculatedSummary.deliveryCharge?.toLocaleString()}</span>
                    </div>
                  )}

                  {calculatedSummary.discount > 0 && (
                    <div className="flex justify-between py-1 text-rose-400">
                      <span>ছাড় / ডিসকাউন্ট:</span>
                      <span className="font-semibold">-৳{calculatedSummary.discount?.toLocaleString()}</span>
                    </div>
                  )}

                  {calculatedSummary.previousDue > 0 && (
                    <div className="flex justify-between py-1 text-amber-400">
                      <span>পূর্বের বকেয়া (Due):</span>
                      <span className="font-semibold">+৳{calculatedSummary.previousDue?.toLocaleString()}</span>
                    </div>
                  )}

                  <div className="border-t border-slate-800 pt-2 flex justify-between text-sm font-bold text-white">
                    <span>সর্বমোট ইনভয়েস:</span>
                    <span className="text-emerald-400">৳{calculatedSummary.grandTotal?.toLocaleString()}</span>
                  </div>

                  {calculatedSummary.amountPaid > 0 && (
                    <div className="flex justify-between py-1 text-emerald-300">
                      <span>পরিশোধিত অগ্রিম:</span>
                      <span className="font-semibold">৳{calculatedSummary.amountPaid?.toLocaleString()}</span>
                    </div>
                  )}

                  <div className="bg-slate-950 p-3 rounded-xl border border-slate-800 flex justify-between items-center text-xs">
                    <span className="font-medium text-slate-400">কাস্টমারের অবশিষ্ট বকেয়া:</span>
                    <span className="text-base font-bold text-amber-400">৳{calculatedSummary.netBalance?.toLocaleString()}</span>
                  </div>
                </div>
              ) : (
                <div className="py-6 text-center text-xs text-slate-500">হিসাব করা হচ্ছে...</div>
              )}

              {/* Direct OMS Bridge Buttons */}
              <div className="pt-2 space-y-2.5">
                <button
                  type="button"
                  onClick={() => handleCreateOMSOrder(false)}
                  disabled={isCreatingOrder}
                  className="w-full py-2.5 px-3 bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-400 hover:to-teal-400 text-slate-950 font-bold rounded-xl text-xs flex flex-col items-center justify-center gap-0.5 shadow-lg shadow-emerald-500/20 transition-all cursor-pointer disabled:opacity-50"
                >
                  <div className="flex items-center gap-2">
                    <ShoppingCart className="w-4 h-4" />
                    <span>{isCreatingOrder ? 'অর্ডার তৈরি হচ্ছে...' : 'সরাসরি OMS-এ অর্ডার তৈরি করুন'}</span>
                  </div>
                  <span className="text-[10px] text-slate-900/80 font-normal">
                    (ডাটাবেজ ও বাকির খাতায় অর্ডার রেকর্ড হবে, কাস্টমারকে মেমো যাবে না)
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => handleCreateOMSOrder(true)}
                  disabled={isCreatingOrder}
                  className="w-full py-2.5 px-3 bg-slate-800 hover:bg-slate-750 hover:border-emerald-400/50 text-emerald-400 border border-emerald-500/30 rounded-xl text-xs font-semibold flex flex-col items-center justify-center gap-0.5 transition-all cursor-pointer disabled:opacity-50"
                >
                  <div className="flex items-center gap-2">
                    <Send className="w-4 h-4" />
                    <span>অর্ডার তৈরি ও ১-ক্লিকে হোয়াটসঅ্যাপে মেমো পাঠান</span>
                  </div>
                  <span className="text-[10px] text-emerald-300/80 font-normal">
                    (OMS-এ সেভ হবে + গ্রাহকের হোয়াটসঅ্যাপে সরাসরি মেমো সেন্ড হবে)
                  </span>
                </button>
              </div>

              {createdOrderResult && (
                <div className="p-3 bg-emerald-500/10 border border-emerald-500/30 rounded-xl flex items-center justify-between text-xs text-emerald-300">
                  <div className="flex items-center gap-2">
                    <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                    <span>অর্ডার #{createdOrderResult.order?.id} OMS-এ সক্রিয়!</span>
                  </div>
                  <button
                    onClick={handleSendWhatsAppMemoDirect}
                    disabled={isSendingMemo}
                    className="px-2.5 py-1 bg-emerald-500 text-slate-950 font-bold rounded-lg text-[10px] hover:bg-emerald-400 cursor-pointer"
                  >
                    {isSendingMemo ? 'পাঠানো হচ্ছে...' : 'মেমো পাঠান'}
                  </button>
                </div>
              )}
            </div>

            {/* Generated Memo Text Preview */}
            <div className="bg-slate-900/60 border border-slate-800 rounded-3xl p-5 sm:p-6 space-y-3">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-semibold text-white flex items-center gap-1.5">
                  <FileCheck className="w-4 h-4 text-emerald-400" />
                  <span>কাস্টমার হোয়াটসঅ্যাপ মেমো প্রিভিউ</span>
                </h4>
                <button
                  onClick={() => {
                    if (createdOrderResult?.memoText) {
                      navigator.clipboard.writeText(createdOrderResult.memoText);
                      showToast('মেমো কপি হয়েছে!');
                    }
                  }}
                  className="text-slate-400 hover:text-white p-1 cursor-pointer"
                >
                  <Copy className="w-3.5 h-3.5" />
                </button>
              </div>

              <div className="p-3.5 bg-slate-950 border border-slate-800/80 rounded-2xl text-[11px] text-slate-300 font-mono whitespace-pre-wrap leading-relaxed max-h-56 overflow-y-auto">
                {createdOrderResult?.memoText || (
                  <span className="text-slate-600">
                    অর্ডার তৈরি করার পর গ্রাহকের জন্য স্বচ্ছ বা সাধারণ কাস্টমাইজড মেমো প্রিভিউ এখানে তৈরি হবে...
                  </span>
                )}
              </div>
            </div>

          </div>
        </div>
      )}

      {/* ===================================================================== */}
      {/* TAB 4: Due Ledger & 1-Click Collection                                */}
      {/* ===================================================================== */}
      {activeSubTab === 'dues' && (
        <div className="bg-slate-900/60 border border-slate-800 rounded-3xl p-5 sm:p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h3 className="text-lg font-bold text-white flex items-center gap-2">
                <BookOpen className="w-5 h-5 text-amber-400" />
                <span>মাছের বাকির খাতা ও ১-ক্লিক হোয়াটসঅ্যাপ তাগাদা</span>
              </h3>
              <p className="text-xs text-slate-400 mt-0.5">
                কাস্টমার ডাটাবেজ ও OMS-এর সাথে লাইভ সংযুক্ত। এক ক্লিকেই বকেয়া পরিশোধের নোটিশ চলে যাবে।
              </p>
            </div>

            <div className="flex items-center gap-3">
              <div className="px-4 py-2 rounded-xl bg-slate-950 border border-slate-800 text-right">
                <span className="text-[10px] text-slate-500 uppercase block">মোট বকেয়া (Outstanding)</span>
                <span className="text-lg font-bold text-amber-400 font-mono">৳{totalOutstanding.toLocaleString()}</span>
              </div>

              <button
                onClick={loadDues}
                disabled={isLoadingDues}
                className="p-2.5 bg-slate-800 hover:bg-slate-700 rounded-xl text-slate-300 hover:text-white transition-colors cursor-pointer"
              >
                <RefreshCw className={`w-4 h-4 ${isLoadingDues ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {/* Dues Table */}
          <div className="overflow-x-auto rounded-2xl border border-slate-800">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-950/80 text-slate-400 uppercase text-[10px] border-b border-slate-800">
                <tr>
                  <th className="py-3 px-4">গ্রাহকের নাম</th>
                  <th className="py-3 px-4">মোবাইল নম্বর</th>
                  <th className="py-3 px-4">বকেয়ার পরিমাণ</th>
                  <th className="py-3 px-4">সর্বশেষ কেনাকাটা</th>
                  <th className="py-3 px-4 text-right">হোয়াটসঅ্যাপে তাগাদা</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {dueCustomers.length > 0 ? (
                  dueCustomers.map(c => (
                    <tr key={c.id} className="hover:bg-slate-800/30 transition-colors">
                      <td className="py-3 px-4 font-semibold text-white">{c.name || 'নাম নেই'}</td>
                      <td className="py-3 px-4 font-mono text-slate-300">{c.number}</td>
                      <td className="py-3 px-4 font-bold text-amber-400 font-mono text-sm">
                        ৳{parseFloat(String(c.previous_due)).toLocaleString()}
                      </td>
                      <td className="py-3 px-4 text-slate-400">
                        {c.last_purchase ? new Date(c.last_purchase).toLocaleDateString('bn-BD') : 'তথ্য নেই'}
                      </td>
                      <td className="py-3 px-4 text-right">
                        <button
                          onClick={() => handleSendPaymentReminder(c)}
                          disabled={sendingReminderId === c.id}
                          className="px-3 py-1.5 bg-amber-500/10 hover:bg-amber-500/20 border border-amber-500/30 text-amber-300 font-semibold rounded-lg text-xs inline-flex items-center gap-1.5 transition-all cursor-pointer disabled:opacity-50"
                        >
                          <Send className="w-3.5 h-3.5" />
                          <span>{sendingReminderId === c.id ? 'পাঠানো হচ্ছে...' : 'তাগাদা পাঠান'}</span>
                        </button>
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={5} className="py-8 text-center text-slate-500">
                      কোনো বকেয়া কাস্টমার পাওয়া যায়নি।
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}


      {/* ===================================================================== */}
      {/* Searchable Fish Product Selector Modal for Order Builder               */}
      {/* ===================================================================== */}
      {isSelectFishModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/85 backdrop-blur-md flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-3xl p-6 max-w-2xl w-full shadow-2xl space-y-4 max-h-[90vh] flex flex-col">
            {/* Modal Header */}
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center">
                  <Fish className="w-5 h-5 text-emerald-400" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white">
                    {targetReplaceIndex !== null ? 'মাছ পরিবর্তন করুন' : 'অর্ডারের জন্য মাছ নির্বাচন করুন'}
                  </h3>
                  <p className="text-xs text-slate-400">
                    ক্যাটালগ থেকে কাঙ্ক্ষিত মাছ সিলেক্ট করলেই বর্তমান বিক্রয় দর ও তথ্য স্বয়ংক্রিয়ভাবে বসে যাবে
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setIsSelectFishModalOpen(false);
                  setTargetReplaceIndex(null);
                }}
                className="w-8 h-8 rounded-full bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white flex items-center justify-center transition-colors cursor-pointer"
              >
                ✕
              </button>
            </div>

            {/* Live Search Input */}
            <div className="relative">
              <Search className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={selectFishSearch}
                onChange={(e) => setSelectFishSearch(e.target.value)}
                placeholder="মাছের নাম লিখে সার্চ করুন (যেমন: ইলিশ, রুই, চিতল, বোয়াল)..."
                autoFocus
                className="w-full pl-10 pr-16 py-2.5 bg-slate-950 border border-slate-800 rounded-xl text-sm text-white placeholder-slate-500 focus:outline-none focus:ring-1 focus:ring-emerald-500"
              />
              {selectFishSearch && (
                <button
                  type="button"
                  onClick={() => setSelectFishSearch('')}
                  className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-400 hover:text-white px-1.5 py-0.5 rounded bg-slate-800"
                >
                  ক্লিয়ার
                </button>
              )}
            </div>

            {/* Fish List / Grid */}
            <div className="flex-1 overflow-y-auto space-y-2.5 pr-1 max-h-[380px]">
              {catalogProducts
                .filter(p => !selectFishSearch.trim() || p.name.toLowerCase().includes(selectFishSearch.toLowerCase()))
                .map(product => {
                  const parsed = parseRate(product.price);
                  return (
                    <div
                      key={product.id}
                      onClick={() => handleSelectProductForOrder(product)}
                      className="p-3 bg-slate-950/70 hover:bg-slate-800/80 border border-slate-800/80 hover:border-emerald-500/50 rounded-2xl flex items-center justify-between gap-3 transition-all cursor-pointer group"
                    >
                      <div className="flex items-center gap-3">
                        <div className="w-10 h-10 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center group-hover:scale-105 transition-transform flex-shrink-0">
                          <Fish className="w-5 h-5 text-emerald-400" />
                        </div>
                        <div>
                          <h4 className="text-sm font-bold text-white group-hover:text-emerald-400 transition-colors">
                            {product.name}
                          </h4>
                          <div className="flex items-center gap-2 mt-0.5">
                            <span className="text-xs text-slate-400">{parsed.size}</span>
                            <span className="text-slate-600">•</span>
                            <span className={`text-[10px] px-2 py-0.5 rounded-full ${
                              product.stock_quantity > 0 ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20' : 'bg-rose-500/10 text-rose-400'
                            }`}>
                              {product.stock_quantity > 0 ? `স্টক: ${product.stock_quantity} কেজি` : 'স্টক শেষ'}
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-3">
                        <div className="text-right">
                          <span className="text-[10px] text-slate-500 uppercase block">বিক্রয় দর</span>
                          <span className="text-base font-bold text-emerald-400 font-mono">
                            ৳{parsed.retail} <span className="text-xs font-normal text-slate-400">/কেজি</span>
                          </span>
                        </div>
                        <button
                          type="button"
                          className="px-3.5 py-1.5 bg-emerald-500 text-slate-950 font-bold text-xs rounded-xl flex items-center gap-1 shadow-md shadow-emerald-500/20 group-hover:bg-emerald-400 transition-all pointer-events-none"
                        >
                          <Plus className="w-3.5 h-3.5" />
                          <span>সিলেক্ট করুন</span>
                        </button>
                      </div>
                    </div>
                  );
                })}

              {catalogProducts.filter(p => !selectFishSearch.trim() || p.name.toLowerCase().includes(selectFishSearch.toLowerCase())).length === 0 && (
                <div className="py-12 text-center text-slate-500 space-y-3">
                  <Fish className="w-8 h-8 mx-auto text-slate-700" />
                  <p className="text-sm">'{selectFishSearch}' নামে কোনো মাছ ক্যাটালগে পাওয়া যায়নি</p>
                  <button
                    type="button"
                    onClick={handleAddCustomFishRow}
                    className="px-3.5 py-1.5 bg-slate-800 hover:bg-slate-700 text-emerald-400 text-xs rounded-xl inline-flex items-center gap-1 transition-all"
                  >
                    <span>✏️ এই নামে কাস্টম মাছ হিসেবে যোগ করুন</span>
                  </button>
                </div>
              )}
            </div>

            {/* Modal Footer */}
            <div className="pt-3 border-t border-slate-800 flex items-center justify-between">
              <button
                type="button"
                onClick={handleAddCustomFishRow}
                className="text-xs text-slate-400 hover:text-emerald-400 flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                <span>✏️ ক্যাটালগে নেই এমন কাস্টম মাছ যোগ করুন</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setIsSelectFishModalOpen(false);
                  setTargetReplaceIndex(null);
                }}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-xs font-semibold cursor-pointer"
              >
                বন্ধ করুন
              </button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};

export default FishBusinessView;
