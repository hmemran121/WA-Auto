import React, { useState, useEffect, useRef } from 'react';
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
  Layers,
  ChevronRight,
  Info,
  Tag,
  Boxes,
  X,
  MessageSquare,
  ArrowRight,
  ExternalLink,
  SlidersHorizontal,
  ChevronDown,
  ShoppingBag
} from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { apiFetch, API_BASE_URL, newIdempotencyKey } from '../services/apiClient';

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
  { id: 'whole', label: 'Whole Fish (No Cut)', loss: 0, desc: '0% Loss' },
  { id: 'gutted_scaled', label: 'Gutted & Scaled', loss: 10, desc: '10% Loss' },
  { id: 'steaks', label: 'Steaks / Slices', loss: 15, desc: '15% Loss' },
  { id: 'fillet', label: 'Fillet / Boneless', loss: 35, desc: '35% Loss' },
  { id: 'custom', label: 'Custom Cut %', loss: 0, desc: 'Custom' }
] as const;

// Smart rate extractor for price strings
const parseRate = (priceStr: string | null | undefined): { wholesale: string; retail: string; size: string } => {
  if (!priceStr) return { wholesale: '450', retail: '550', size: '1-2 kg' };
  const numbers = priceStr.match(/\d+/g);
  if (!numbers || numbers.length === 0) return { wholesale: '450', retail: '550', size: 'Standard Size' };
  if (numbers.length >= 2) {
    const min = parseInt(numbers[0], 10);
    const max = parseInt(numbers[1], 10);
    return {
      wholesale: String(min),
      retail: String(max),
      size: `${min >= 1000 ? (min / 1000).toFixed(1) : min} - ${max >= 1000 ? (max / 1000).toFixed(1) : max} kg`
    };
  }
  const single = parseInt(numbers[0], 10);
  return {
    wholesale: String(Math.round(single * 0.85)),
    retail: String(single),
    size: 'Standard Size'
  };
};

export const FishBusinessView: React.FC = () => {
  type SubTabKey = 'catalog' | 'broadcast' | 'orders' | 'dues';
  const [activeSubTab, setActiveSubTab] = useState<SubTabKey>('catalog');

  // Auto-scroll tab container refs to smoothly center the selected tab in view
  const tabContainerRef = useRef<HTMLDivElement>(null);
  const tabButtonRefs = useRef<{ [key in SubTabKey]?: HTMLButtonElement | null }>({});
  const scrollAnimRef = useRef<number | null>(null);

  // Smooth cubic easeInOut for premium fluid motion
  const easeInOutCubic = (t: number) => {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  };

  // Smoothly center the active tab inside the horizontal tab bar with custom cubic easing
  useEffect(() => {
    const scrollToActiveTab = () => {
      const container = tabContainerRef.current;
      const targetTab = tabButtonRefs.current[activeSubTab];
      if (!container || !targetTab) return;

      const containerRect = container.getBoundingClientRect();
      const targetRect = targetTab.getBoundingClientRect();

      const currentScrollLeft = container.scrollLeft;
      const relativeLeft = targetRect.left - containerRect.left;
      const scrollLeftTarget = Math.max(0, currentScrollLeft + relativeLeft - (containerRect.width / 2) + (targetRect.width / 2));

      // Cancel any ongoing animation frame
      if (scrollAnimRef.current) {
        cancelAnimationFrame(scrollAnimRef.current);
      }

      const startLeft = container.scrollLeft;
      const distance = scrollLeftTarget - startLeft;

      if (Math.abs(distance) < 2) return;

      // Dynamic duration (340ms to 520ms) based on travel distance for natural physics
      const duration = Math.min(520, Math.max(340, Math.abs(distance) * 0.75));
      const startTime = performance.now();

      const step = (now: number) => {
        const elapsed = now - startTime;
        const progress = Math.min(elapsed / duration, 1);
        const ease = easeInOutCubic(progress);

        container.scrollLeft = startLeft + distance * ease;

        if (progress < 1) {
          scrollAnimRef.current = requestAnimationFrame(step);
        } else {
          scrollAnimRef.current = null;
        }
      };

      scrollAnimRef.current = requestAnimationFrame(step);
    };

    const timer = setTimeout(scrollToActiveTab, 40);
    return () => {
      clearTimeout(timer);
      if (scrollAnimRef.current) {
        cancelAnimationFrame(scrollAnimRef.current);
      }
    };
  }, [activeSubTab]);

  // Floating Toast Notification
  const [toastMessage, setToastMessage] = useState<{ text: string; type: 'success' | 'error' | 'info' } | null>(null);

  const showToast = (text: string, type: 'success' | 'error' | 'info' = 'success') => {
    setToastMessage({ text, type });
    setTimeout(() => setToastMessage(null), 3500);
  };

  // =========================================================================
  // Master Product Catalog State
  // =========================================================================
  const [catalogProducts, setCatalogProducts] = useState<CatalogProduct[]>([]);
  const [catalogSearch, setCatalogSearch] = useState('');
  const [stockFilter, setStockFilter] = useState<'all' | 'in_stock' | 'low_stock'>('all');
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
  const [customNote, setCustomNote] = useState('Fresh river catch of the morning. Packaged in thermocol ice box for safe home delivery.');
  const [generatedSpintax, setGeneratedSpintax] = useState('');
  const [isCopiedTemplate, setIsCopiedTemplate] = useState(false);
  const [isSavingRates, setIsSavingRates] = useState(false);
  const [isSavingTemplate, setIsSavingTemplate] = useState(false);

  // Local Instant Anti-Ban Spintax Generator
  const buildLocalSpintax = (items: RateRow[], note = '') => {
    const today = new Date().toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' });
    const itemLines = items.map(it => {
      const wholesale = it.wholesaleRate ? `   • Wholesale: ৳${it.wholesaleRate}/kg\n` : '';
      const retail = it.retailRate ? `   • Retail: ৳${it.retailRate}/kg` : '';
      return `🐟 *${it.name}* (${it.size || 'Standard'})\n${wholesale}${retail}`;
    }).join('\n\n');

    return `{Hello|Dear Customer|Greetings},\n\n` +
      `📅 *Today's Fresh Fish Market Rates (${today})*\n` +
      `{100% formalin-free river & sea collection|Fresh morning catch price list}:\n\n` +
      `${itemLines}\n\n` +
      (note ? `📌 *Note:* ${note}\n\n` : '') +
      `📦 {Packaging: Secure thermocol ice box delivery|Home delivery available}\n` +
      `📲 {Reply to this message to order or call directly|Book your fresh catch now}.\n\n` +
      `{Best Regards|Warm Wishes},\n*{CompanyName}*`;
  };

  // Fetch live products
  const loadCatalog = async () => {
    setIsLoadingCatalog(true);
    try {
      let products: CatalogProduct[] = [];

      try {
        const res = await apiFetch('/api/v1/fish/catalog');
        const data = await res.json();
        if (data?.success && Array.isArray(data?.data?.catalog) && data.data.catalog.length > 0) {
          products = data.data.catalog;
        }
      } catch (err) {
        console.warn('[FISH-CATALOG] Tier 1 fetch error, triggering fallback:', err);
      }

      if (products.length === 0) {
        try {
          const fbRes = await apiFetch(`${API_BASE_URL}/api/ai-brain/products?limit=100`);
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
          console.error('[FISH-CATALOG] Fallback fetch error:', fbErr);
        }
      }

      if (products.length > 0) {
        setCatalogProducts(products);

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
      showToast('Please enter fish name', 'error');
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
        showToast(`'${newFishName}' added to catalog successfully!`);
        setNewFishName('');
        setNewFishPrice('');
        setNewFishStock('20');
        setShowAddProductModal(false);
        loadCatalog();
      } else {
        showToast(data.error || 'Failed to add fish', 'error');
      }
    } catch (e: any) {
      showToast(e.message || 'Error occurred', 'error');
    } finally {
      setIsAddingFish(false);
    }
  };

  const handleDeleteFishFromCatalog = async (id: number, name: string) => {
    if (!confirm(`Are you sure you want to remove '${name}' from catalog?`)) return;
    try {
      const res = await apiFetch(`/api/v1/fish/catalog/${id}`, { method: 'DELETE' });
      const data = await res.json();
      if (data.success) {
        showToast(`'${name}' removed from catalog`);
        loadCatalog();
      }
    } catch (e: any) {
      showToast(e.message || 'Error', 'error');
    }
  };

  const handleAddProductToRateSheet = (p: CatalogProduct) => {
    const exists = rateRows.some(r => r.id === p.id);
    if (exists) {
      showToast('This fish is already in the rate sheet', 'info');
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
    showToast(`'${p.name}' added to rate sheet!`);
    setActiveSubTab('broadcast');
  };

  const handleAddAllCatalogToRates = () => {
    if (catalogProducts.length === 0) {
      showToast('Catalog has no products', 'error');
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
    showToast(`${allRows.length} items added to rate sheet!`);
  };

  useEffect(() => {
    if (rateRows.length === 0) {
      setGeneratedSpintax('');
      return;
    }
    setGeneratedSpintax(buildLocalSpintax(rateRows, customNote));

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
        // Fallback local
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
        showToast('Rates synced to catalog successfully!');
        loadCatalog();
      } else {
        showToast(data.error || 'Failed to sync rates', 'error');
      }
    } catch (e: any) {
      showToast(e.message || 'Network error', 'error');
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
          title: `Daily Fish Rates (${new Date().toLocaleDateString('en-US')})`,
          content: generatedSpintax
        })
      });
      const data = await res.json();
      if (data.success) {
        showToast('Saved to Campaign Templates successfully!');
      } else {
        showToast(data.error || 'Failed to save template', 'error');
      }
    } catch (e: any) {
      showToast(e.message || 'Error', 'error');
    } finally {
      setIsSavingTemplate(false);
    }
  };

  // =========================================================================
  // TAB 3: Hybrid Smart Order Builder State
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
      name: 'Padma Chital Fish',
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
  const [orderNotes, setOrderNotes] = useState('Cut thin steaks. Pack with extra ice for delivery.');

  const [calculatedSummary, setCalculatedSummary] = useState<any>(null);
  const [isCreatingOrder, setIsCreatingOrder] = useState(false);
  const fishCreateKeyRef = useRef<string | null>(null); // one key per order intent (B-2 idempotent create)
  const [createdOrderResult, setCreatedOrderResult] = useState<any>(null);
  const [isSendingMemo, setIsSendingMemo] = useState(false);

  // Customer search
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

  // Recalculate order financials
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
        let fishSubtotal = 0;
        const processedItems = orderItems.map(it => {
          let lossPct = 0;
          if (it.cutStyle === 'custom') lossPct = it.customLossPct;
          else {
            const found = CUT_STYLES.find(c => c.id === it.cutStyle);
            lossPct = found ? found.loss : 0;
          }
          const netWeight = Math.max(0, it.grossWeightKg * (1 - lossPct / 100));
          const lineTotal = Math.round(it.grossWeightKg * it.pricePerKg);
          fishSubtotal += lineTotal;
          return {
            ...it,
            lossPercent: lossPct,
            estimatedNetWeightKg: parseFloat(netWeight.toFixed(2)),
            lineTotal
          };
        });
        const pack = parseFloat(packagingCharge) || 0;
        const deliv = parseFloat(deliveryCharge) || 0;
        const disc = parseFloat(discount) || 0;
        const currentBill = fishSubtotal + pack + deliv - disc;
        const prevDue = parseFloat(orderPreviousDue) || 0;
        const grandTotal = currentBill + prevDue;
        const paid = parseFloat(amountPaid) || 0;
        const currentDue = grandTotal - paid;

        setCalculatedSummary({
          items: processedItems,
          fishSubtotal,
          packagingCharge: pack,
          deliveryCharge: deliv,
          discount: disc,
          currentBillAmount: currentBill,
          previousDue: prevDue,
          grandTotalAmount: grandTotal,
          amountPaid: paid,
          currentDueAmount: currentDue
        });
      }
    };
    calc();
  }, [orderItems, packagingCharge, deliveryCharge, discount, orderPreviousDue, amountPaid]);

  // Fish Picker Modal State
  const [isSelectFishModalOpen, setIsSelectFishModalOpen] = useState(false);
  const [selectFishSearch, setSelectFishSearch] = useState('');
  const [fishCategoryFilter, setFishCategoryFilter] = useState('all');
  const [targetReplaceIndex, setTargetReplaceIndex] = useState<number | null>(null);

  const handleOpenFishPicker = (replaceIndex: number | null = null) => {
    setTargetReplaceIndex(replaceIndex);
    setSelectFishSearch('');
    setFishCategoryFilter('all');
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
      showToast(`Selected '${product.name}'`);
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
      showToast(`Added '${product.name}' to order`);
    }
    setIsSelectFishModalOpen(false);
    setSelectFishSearch('');
  };

  const handleAddCustomFishRow = () => {
    const newRow: OrderItemRow = {
      id: `item-${Date.now()}`,
      productId: null,
      name: 'Custom Fish Item',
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
    showToast('Custom fish row added');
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
    showToast(`Added '${p.name}' to order`);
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
      showToast('Customer phone number is required', 'error');
      return;
    }
    if (isCreatingOrder) return;
    if (!fishCreateKeyRef.current) fishCreateKeyRef.current = newIdempotencyKey();
    setIsCreatingOrder(true);
    try {
      const res = await apiFetch('/api/v1/fish/orders/create', {
        method: 'POST',
        body: JSON.stringify({
          customerNumber: orderCustomerPhone.trim(),
          customerName: orderCustomerName.trim() || 'Valued Customer',
          shippingAddress: orderShippingAddress.trim(),
          items: orderItems,
          packagingCharge,
          deliveryCharge,
          discount,
          // previousDue is informational only: the server takes the previous due from the ledger (B-2)
          previousDue: orderPreviousDue,
          amountPaid,
          idempotencyKey: fishCreateKeyRef.current,
          orderNotes,
          sendWhatsApp: sendWhatsAppNow
        })
      });
      const data = await res.json();
      if (data.success) {
        fishCreateKeyRef.current = null;
        setCreatedOrderResult(data.data);
        showToast(data.data.merged
          ? `Items added to open Order #${data.data.order.id} (same address)`
          : `Order #${data.data.order.id} saved in OMS!`);
      } else {
        showToast(data.error || 'Failed to create order', 'error');
      }
    } catch (e: any) {
      showToast(e.message || 'Error occurred', 'error');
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
        showToast('WhatsApp memo sent to customer successfully!');
      } else {
        showToast(data.error || 'Failed to send memo', 'error');
      }
    } catch (e: any) {
      showToast(e.message || 'Error', 'error');
    } finally {
      setIsSendingMemo(false);
    }
  };

  // =========================================================================
  // TAB 4: Due Ledger State
  // =========================================================================
  const [dueCustomers, setDueCustomers] = useState<DueCustomer[]>([]);
  const [dueSearch, setDueSearch] = useState('');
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
          customerNumber: c.number,
          customerName: c.name || 'Valued Customer',
          dueAmount: c.previous_due
        })
      });
      const data = await res.json();
      if (data.success) {
        showToast(`Payment reminder sent to ${c.number}!`);
      } else {
        showToast(data.error || 'Failed to send reminder', 'error');
      }
    } catch (e: any) {
      showToast(e.message || 'Error', 'error');
    } finally {
      setSendingReminderId(null);
    }
  };

  // Filtered Catalog
  const filteredCatalog = catalogProducts.filter(p => {
    const matchesSearch = p.name.toLowerCase().includes(catalogSearch.toLowerCase());
    if (!matchesSearch) return false;
    if (stockFilter === 'in_stock') return p.stock_quantity > 0;
    if (stockFilter === 'low_stock') return p.stock_quantity <= 5;
    return true;
  });

  // Filtered Dues
  const filteredDues = dueCustomers.filter(c => {
    const q = dueSearch.toLowerCase();
    return c.name?.toLowerCase().includes(q) || c.number?.includes(q) || c.company_name?.toLowerCase().includes(q);
  });

  return (
    <div className="flex flex-col min-h-full gap-6 w-full font-sans pb-16">
      
      {/* Toast Notification */}
      <AnimatePresence>
        {toastMessage && (
          <motion.div 
            initial={{ opacity: 0, y: -20, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -20, scale: 0.95 }}
            className={`fixed top-5 right-5 z-50 flex items-center gap-3 px-5 py-3 rounded-2xl shadow-xl border text-sm font-bold backdrop-blur-md ${
              toastMessage.type === 'error' 
                ? 'bg-rose-50/95 text-rose-700 border-rose-200' 
                : toastMessage.type === 'info'
                ? 'bg-sky-50/95 text-sky-700 border-sky-200'
                : 'bg-emerald-50/95 text-emerald-800 border-emerald-200'
            }`}
          >
            {toastMessage.type === 'error' ? <AlertCircle size={18} /> : <CheckCircle2 size={18} />}
            <span>{toastMessage.text}</span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 1. Header Area */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-black text-gray-900 tracking-tight flex items-center gap-3">
            <div className="p-2.5 sm:p-3 bg-emerald-50 text-wa-teal rounded-2xl border border-emerald-100 shadow-sm flex items-center justify-center">
              <Fish size={26} className="text-wa-teal" />
            </div>
            Fish Market <span className="text-wa-teal">Command Center</span>
          </h1>
          <p className="text-xs sm:text-sm text-gray-500 font-medium mt-1">
            Live inventory, daily rate broadcast, hybrid OMS orders & customer due ledger
          </p>
        </div>

        <div className="flex items-center gap-2 self-start sm:self-auto">
          <button 
            onClick={() => setShowAddProductModal(true)}
            className="bg-wa-teal text-white px-4 py-2.5 rounded-xl font-black text-xs uppercase tracking-wider hover:bg-emerald-600 active:scale-95 transition-all shadow-md shadow-wa-teal/15 flex items-center gap-2 cursor-pointer"
          >
            <Plus size={16} /> Add Fish
          </button>
          <button 
            onClick={() => { loadCatalog(); if (activeSubTab === 'dues') loadDues(); }}
            title="Refresh"
            className="p-2.5 bg-white border border-gray-200 rounded-xl hover:bg-gray-50 text-gray-600 transition-all active:scale-95 cursor-pointer shadow-sm"
          >
            <RefreshCw size={18} className={isLoadingCatalog ? 'animate-spin text-wa-teal' : ''} />
          </button>
        </div>
      </div>

      {/* 2. Top 4 Interactive KPI Stat Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        {/* Card 1 */}
        <div 
          onClick={() => setActiveSubTab('catalog')}
          className={`bg-white p-4 sm:p-5 rounded-2xl sm:rounded-3xl border shadow-sm flex items-center justify-between cursor-pointer transition-all duration-300 hover:scale-[1.015] active:scale-[0.985] hover:shadow-md ${
            activeSubTab === 'catalog' ? 'border-wa-teal ring-2 ring-wa-teal/20 bg-emerald-50/15' : 'border-gray-100 hover:border-gray-200'
          }`}
        >
          <div>
            <p className="text-[10px] sm:text-xs font-black text-gray-400 uppercase tracking-widest">Catalog Inventory</p>
            <h3 className="text-xl sm:text-2xl font-black text-gray-900 mt-1">{catalogProducts.length} <span className="text-xs font-semibold text-gray-400">Items</span></h3>
            <span className="inline-flex items-center gap-1 text-[10px] font-bold text-emerald-600 mt-1">
              ● Live Stock
            </span>
          </div>
          <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-2xl bg-emerald-50 text-emerald-600 flex items-center justify-center border border-emerald-100">
            <Fish size={22} />
          </div>
        </div>

        {/* Card 2 */}
        <div 
          onClick={() => setActiveSubTab('broadcast')}
          className={`bg-white p-4 sm:p-5 rounded-2xl sm:rounded-3xl border shadow-sm flex items-center justify-between cursor-pointer transition-all duration-300 hover:scale-[1.015] active:scale-[0.985] hover:shadow-md ${
            activeSubTab === 'broadcast' ? 'border-amber-400 ring-2 ring-amber-400/20 bg-amber-50/15' : 'border-gray-100 hover:border-gray-200'
          }`}
        >
          <div>
            <p className="text-[10px] sm:text-xs font-black text-gray-400 uppercase tracking-widest">Daily Rate Sheet</p>
            <h3 className="text-xl sm:text-2xl font-black text-gray-900 mt-1">{rateRows.length} <span className="text-xs font-semibold text-gray-400">Items</span></h3>
            <span className="inline-flex items-center gap-1 text-[10px] font-bold text-amber-600 mt-1">
              ⚡ Spintax Ready
            </span>
          </div>
          <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-2xl bg-amber-50 text-amber-600 flex items-center justify-center border border-amber-100">
            <Sparkles size={22} />
          </div>
        </div>

        {/* Card 3 */}
        <div 
          onClick={() => setActiveSubTab('orders')}
          className={`bg-white p-4 sm:p-5 rounded-2xl sm:rounded-3xl border shadow-sm flex items-center justify-between cursor-pointer transition-all duration-300 hover:scale-[1.015] active:scale-[0.985] hover:shadow-md ${
            activeSubTab === 'orders' ? 'border-indigo-400 ring-2 ring-indigo-400/20 bg-indigo-50/15' : 'border-gray-100 hover:border-gray-200'
          }`}
        >
          <div>
            <p className="text-[10px] sm:text-xs font-black text-gray-400 uppercase tracking-widest">Active Orders</p>
            <h3 className="text-xl sm:text-2xl font-black text-gray-900 mt-1">{orderItems.length} <span className="text-xs font-semibold text-gray-400">Selected</span></h3>
            <span className="inline-flex items-center gap-1 text-[10px] font-bold text-indigo-600 mt-1">
              🏷️ Hybrid OMS
            </span>
          </div>
          <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-2xl bg-indigo-50 text-indigo-600 flex items-center justify-center border border-indigo-100">
            <ShoppingCart size={22} />
          </div>
        </div>

        {/* Card 4 */}
        <div 
          onClick={() => setActiveSubTab('dues')}
          className={`bg-white p-4 sm:p-5 rounded-2xl sm:rounded-3xl border shadow-sm flex items-center justify-between cursor-pointer transition-all duration-300 hover:scale-[1.015] active:scale-[0.985] hover:shadow-md ${
            activeSubTab === 'dues' ? 'border-rose-400 ring-2 ring-rose-400/20 bg-rose-50/15' : 'border-gray-100 hover:border-gray-200'
          }`}
        >
          <div>
            <p className="text-[10px] sm:text-xs font-black text-gray-400 uppercase tracking-widest">Total Receivables</p>
            <h3 className="text-xl sm:text-2xl font-black text-rose-600 mt-1">৳{totalOutstanding.toLocaleString()}</h3>
            <span className="inline-flex items-center gap-1 text-[10px] font-bold text-rose-500 mt-1">
              👥 {dueCustomers.length} Customers
            </span>
          </div>
          <div className="w-10 h-10 sm:w-12 sm:h-12 rounded-2xl bg-rose-50 text-rose-600 flex items-center justify-center border border-rose-100">
            <Receipt size={22} />
          </div>
        </div>
      </div>

      {/* 3. Dedicated Primary Navigation Section (Separated & Prominent) */}
      <div className="bg-white p-2.5 sm:p-3 rounded-2xl border border-gray-200/90 shadow-sm flex-shrink-0">
        <div 
          ref={tabContainerRef}
          className="flex items-center gap-2.5 sm:gap-3 overflow-x-auto modern-scrollbar pt-1 pb-2.5 px-1"
        >
          {/* Tab 1 */}
          <button
            ref={(el) => { tabButtonRefs.current['catalog'] = el; }}
            type="button"
            onClick={() => setActiveSubTab('catalog')}
            className={`relative flex items-center px-5 py-2.5 sm:py-3 rounded-xl text-xs font-black uppercase tracking-wider transition-colors duration-200 whitespace-nowrap flex-shrink-0 cursor-pointer overflow-hidden ${
              activeSubTab === 'catalog'
                ? 'text-white border border-transparent'
                : 'bg-gray-50/90 text-gray-700 hover:text-gray-900 hover:bg-gray-100 border border-gray-200/70'
            }`}
          >
            {activeSubTab === 'catalog' && (
              <motion.div
                layoutId="activeSubTabIndicator"
                className="absolute inset-0 bg-wa-teal rounded-xl shadow-md shadow-wa-teal/25 border border-wa-teal"
                transition={{ type: 'spring', bounce: 0.15, duration: 0.45 }}
              />
            )}
            <span className="relative z-10 flex items-center gap-2.5 sm:gap-3">
              <Fish size={16} className={activeSubTab === 'catalog' ? 'text-white' : 'text-wa-teal'} />
              <span>1. Catalog & Inventory</span>
              <span className={`ml-1.5 px-2.5 py-0.5 rounded-lg text-[10px] font-black transition-colors ${
                activeSubTab === 'catalog' ? 'bg-white/20 text-white' : 'bg-gray-200 text-gray-700'
              }`}>
                {catalogProducts.length}
              </span>
            </span>
          </button>

          {/* Tab 2 */}
          <button
            ref={(el) => { tabButtonRefs.current['broadcast'] = el; }}
            type="button"
            onClick={() => setActiveSubTab('broadcast')}
            className={`relative flex items-center px-5 py-2.5 sm:py-3 rounded-xl text-xs font-black uppercase tracking-wider transition-colors duration-200 whitespace-nowrap flex-shrink-0 cursor-pointer overflow-hidden ${
              activeSubTab === 'broadcast'
                ? 'text-white border border-transparent'
                : 'bg-gray-50/90 text-gray-700 hover:text-gray-900 hover:bg-gray-100 border border-gray-200/70'
            }`}
          >
            {activeSubTab === 'broadcast' && (
              <motion.div
                layoutId="activeSubTabIndicator"
                className="absolute inset-0 bg-wa-teal rounded-xl shadow-md shadow-wa-teal/25 border border-wa-teal"
                transition={{ type: 'spring', bounce: 0.15, duration: 0.45 }}
              />
            )}
            <span className="relative z-10 flex items-center gap-2.5 sm:gap-3">
              <Sparkles size={16} className={activeSubTab === 'broadcast' ? 'text-white' : 'text-amber-500'} />
              <span>2. Market Rates & Broadcast</span>
              <span className={`ml-1.5 px-2.5 py-0.5 rounded-lg text-[10px] font-black transition-colors ${
                activeSubTab === 'broadcast' ? 'bg-white/20 text-white' : 'bg-gray-200 text-gray-700'
              }`}>
                {rateRows.length}
              </span>
            </span>
          </button>

          {/* Tab 3 */}
          <button
            ref={(el) => { tabButtonRefs.current['orders'] = el; }}
            type="button"
            onClick={() => setActiveSubTab('orders')}
            className={`relative flex items-center px-5 py-2.5 sm:py-3 rounded-xl text-xs font-black uppercase tracking-wider transition-colors duration-200 whitespace-nowrap flex-shrink-0 cursor-pointer overflow-hidden ${
              activeSubTab === 'orders'
                ? 'text-white border border-transparent'
                : 'bg-gray-50/90 text-gray-700 hover:text-gray-900 hover:bg-gray-100 border border-gray-200/70'
            }`}
          >
            {activeSubTab === 'orders' && (
              <motion.div
                layoutId="activeSubTabIndicator"
                className="absolute inset-0 bg-wa-teal rounded-xl shadow-md shadow-wa-teal/25 border border-wa-teal"
                transition={{ type: 'spring', bounce: 0.15, duration: 0.45 }}
              />
            )}
            <span className="relative z-10 flex items-center gap-2.5 sm:gap-3">
              <ShoppingCart size={16} className={activeSubTab === 'orders' ? 'text-white' : 'text-indigo-600'} />
              <span>3. Smart Order Builder</span>
              {orderItems.length > 0 && (
                <span className={`ml-1.5 px-2.5 py-0.5 rounded-lg text-[10px] font-black transition-colors ${
                  activeSubTab === 'orders' ? 'bg-white/20 text-white' : 'bg-indigo-100 text-indigo-700'
                }`}>
                  {orderItems.length}
                </span>
              )}
            </span>
          </button>

          {/* Tab 4 */}
          <button
            ref={(el) => { tabButtonRefs.current['dues'] = el; }}
            type="button"
            onClick={() => setActiveSubTab('dues')}
            className={`relative flex items-center px-5 py-2.5 sm:py-3 rounded-xl text-xs font-black uppercase tracking-wider transition-colors duration-200 whitespace-nowrap flex-shrink-0 cursor-pointer overflow-hidden ${
              activeSubTab === 'dues'
                ? 'text-white border border-transparent'
                : 'bg-gray-50/90 text-gray-700 hover:text-gray-900 hover:bg-gray-100 border border-gray-200/70'
            }`}
          >
            {activeSubTab === 'dues' && (
              <motion.div
                layoutId="activeSubTabIndicator"
                className="absolute inset-0 bg-wa-teal rounded-xl shadow-md shadow-wa-teal/25 border border-wa-teal"
                transition={{ type: 'spring', bounce: 0.15, duration: 0.45 }}
              />
            )}
            <span className="relative z-10 flex items-center gap-2.5 sm:gap-3">
              <Receipt size={16} className={activeSubTab === 'dues' ? 'text-white' : 'text-rose-600'} />
              <span>4. Customer Due Ledger</span>
              {dueCustomers.length > 0 && (
                <span className={`ml-1.5 px-2.5 py-0.5 rounded-lg text-[10px] font-black transition-colors ${
                  activeSubTab === 'dues' ? 'bg-white/20 text-white' : 'bg-rose-100 text-rose-700'
                }`}>
                  {dueCustomers.length}
                </span>
              )}
            </span>
          </button>
        </div>
      </div>

      {/* ========================================================================= */}
      {/* TAB 1: Live Catalog & Inventory                                           */}
      {/* ========================================================================= */}
      {activeSubTab === 'catalog' && (
        <motion.div 
          key="catalog"
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.25, ease: 'easeOut' }}
          className="space-y-4"
        >
          {/* Controls Bar */}
          <div className="bg-white p-3 sm:p-4 rounded-2xl border border-gray-100 shadow-sm flex flex-col sm:flex-row gap-3 items-center justify-between">
            <div className="relative w-full sm:w-80">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" size={16} />
              <input 
                type="text" 
                placeholder="Search fish (e.g. Hilsa, Salmon, Rohu)..."
                value={catalogSearch}
                onChange={(e) => setCatalogSearch(e.target.value)}
                className="w-full pl-9 pr-4 py-2 bg-gray-50 border-none rounded-xl focus:ring-2 focus:ring-wa-teal/20 text-xs sm:text-sm outline-none font-medium"
              />
            </div>

            <div className="flex items-center gap-2 w-full sm:w-auto overflow-x-auto modern-scrollbar pb-1">
              <button 
                onClick={() => setStockFilter('all')}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all whitespace-nowrap cursor-pointer ${stockFilter === 'all' ? 'bg-gray-900 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'}`}
              >
                All ({catalogProducts.length})
              </button>
              <button 
                onClick={() => setStockFilter('in_stock')}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all whitespace-nowrap cursor-pointer ${stockFilter === 'in_stock' ? 'bg-emerald-600 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'}`}
              >
                In Stock
              </button>
              <button 
                onClick={() => setStockFilter('low_stock')}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all whitespace-nowrap cursor-pointer ${stockFilter === 'low_stock' ? 'bg-amber-600 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'}`}
              >
                Low Stock
              </button>
            </div>
          </div>

          {/* Cards Grid */}
          {isLoadingCatalog ? (
            <div className="bg-white rounded-3xl p-12 text-center border border-gray-100 shadow-sm">
              <div className="w-10 h-10 border-4 border-wa-teal border-t-transparent rounded-full animate-spin mx-auto mb-3" />
              <p className="text-gray-500 font-bold text-sm">Loading live fish database...</p>
            </div>
          ) : filteredCatalog.length === 0 ? (
            <div className="bg-white rounded-3xl p-12 text-center border border-gray-100 shadow-sm space-y-3">
              <div className="w-16 h-16 bg-emerald-50 text-wa-teal rounded-3xl flex items-center justify-center mx-auto">
                <Fish size={32} />
              </div>
              <h3 className="text-lg font-black text-gray-800">No Fish Products Found</h3>
              <p className="text-xs text-gray-400 max-w-md mx-auto">
                No items match your filter criteria. Click '+ Add Fish' to register a new product.
              </p>
              <button
                onClick={() => setShowAddProductModal(true)}
                className="bg-wa-teal text-white px-5 py-2.5 rounded-xl font-black text-xs uppercase tracking-wider hover:bg-emerald-600 transition-all inline-flex items-center gap-2 cursor-pointer shadow-sm"
              >
                <Plus size={16} /> Add Fish
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4 gap-4">
              {filteredCatalog.map(product => {
                const parsed = parseRate(product.price);
                const isLowStock = product.stock_quantity <= 5;

                return (
                  <div 
                    key={product.id}
                    className="bg-white rounded-2xl sm:rounded-3xl border border-gray-100/90 shadow-sm hover:shadow-lg transition-all duration-300 p-4 sm:p-5 flex flex-col justify-between group hover:border-emerald-200"
                  >
                    <div>
                      {/* Top Badges */}
                      <div className="flex items-center justify-between gap-2 mb-3">
                        <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider ${
                          isLowStock ? 'bg-amber-50 text-amber-600 border border-amber-200' : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                        }`}>
                          {isLowStock ? `Low Stock (${product.stock_quantity} kg)` : `Stock: ${product.stock_quantity} kg`}
                        </span>
                        <button
                          onClick={() => handleDeleteFishFromCatalog(product.id, product.name)}
                          title="Delete"
                          className="opacity-0 group-hover:opacity-100 text-gray-400 hover:text-rose-600 transition-all p-1 cursor-pointer"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>

                      {/* Visual & Title */}
                      <div className="flex items-center gap-3 mb-3">
                        <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-emerald-50 to-teal-100 text-wa-teal flex items-center justify-center flex-shrink-0 group-hover:scale-105 transition-transform border border-emerald-100">
                          <Fish size={24} />
                        </div>
                        <div className="overflow-hidden">
                          <h4 className="font-black text-gray-900 text-sm sm:text-base leading-snug line-clamp-1">{product.name}</h4>
                          <span className="text-[11px] font-semibold text-gray-400">{parsed.size}</span>
                        </div>
                      </div>

                      {/* Pricing Tag */}
                      <div className="bg-gray-50/80 rounded-xl p-2.5 border border-gray-100/60 mb-4 flex items-center justify-between">
                        <div>
                          <span className="text-[9px] font-black text-gray-400 uppercase tracking-widest block">Retail Price</span>
                          <span className="text-base sm:text-lg font-black text-wa-teal">৳{parsed.retail} <span className="text-[10px] font-bold text-gray-500">/kg</span></span>
                        </div>
                        <div className="text-right">
                          <span className="text-[9px] font-black text-gray-400 uppercase tracking-widest block">Wholesale</span>
                          <span className="text-xs font-bold text-gray-700">৳{parsed.wholesale} /kg</span>
                        </div>
                      </div>
                    </div>

                    {/* Actions */}
                    <div className="grid grid-cols-2 gap-2 pt-2 border-t border-gray-100">
                      <button
                        onClick={() => handleAddProductDirectToOrder(product)}
                        className="bg-emerald-600 hover:bg-emerald-700 text-white py-2 px-2 rounded-xl text-xs font-black transition-all flex items-center justify-center gap-1.5 shadow-sm active:scale-95 cursor-pointer"
                      >
                        <ShoppingCart size={13} /> + Order
                      </button>
                      <button
                        onClick={() => handleAddProductToRateSheet(product)}
                        className="bg-gray-100 hover:bg-gray-200 text-gray-800 py-2 px-2 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1 active:scale-95 cursor-pointer"
                      >
                        <Plus size={13} /> + Rates
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </motion.div>
      )}

      {/* ========================================================================= */}
      {/* TAB 2: Daily Rate Sheet & Spintax Broadcaster                             */}
      {/* ========================================================================= */}
      {activeSubTab === 'broadcast' && (
        <motion.div 
          key="broadcast"
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.25, ease: 'easeOut' }}
          className="grid grid-cols-1 lg:grid-cols-12 gap-5"
        >
          {/* Left: Editable Rates (lg:col-span-7) */}
          <div className="lg:col-span-7 space-y-4">
            <div className="bg-white p-4 sm:p-6 rounded-3xl border border-gray-100 shadow-sm space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-gray-100">
                <div>
                  <h3 className="text-base sm:text-lg font-black text-gray-900 flex items-center gap-2">
                    <Sparkles size={18} className="text-amber-500" /> Daily Market Rates Manager
                  </h3>
                  <p className="text-xs text-gray-500 font-medium">Configure wholesale & retail rates for today's market broadcast</p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={handleAddAllCatalogToRates}
                    className="px-3 py-1.5 bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-xl text-xs font-bold hover:bg-emerald-100 transition-all cursor-pointer"
                  >
                    + Import All Catalog
                  </button>
                  <button
                    onClick={() => { setRateRows([]); setGeneratedSpintax(''); }}
                    className="p-2 text-gray-400 hover:text-rose-600 rounded-xl hover:bg-gray-50 transition-all cursor-pointer"
                    title="Clear All"
                  >
                    <Trash2 size={16} />
                  </button>
                </div>
              </div>

              {rateRows.length === 0 ? (
                <div className="text-center py-10 bg-gray-50 rounded-2xl border border-dashed border-gray-200">
                  <Fish size={32} className="mx-auto text-gray-300 mb-2" />
                  <p className="text-sm font-bold text-gray-500">No items in the rate sheet</p>
                  <button
                    onClick={handleAddAllCatalogToRates}
                    className="mt-3 text-xs font-black text-wa-teal hover:underline cursor-pointer"
                  >
                    + Load all items from catalog
                  </button>
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="overflow-x-auto modern-scrollbar pb-2">
                    <table className="w-full text-left border-collapse min-w-[550px]">
                      <thead>
                        <tr className="border-b border-gray-100 text-[10px] font-black text-gray-400 uppercase tracking-widest">
                          <th className="py-2.5 px-3">Fish Item</th>
                          <th className="py-2.5 px-2">Size / Grade</th>
                          <th className="py-2.5 px-2">Wholesale (৳/kg)</th>
                          <th className="py-2.5 px-2">Retail (৳/kg)</th>
                          <th className="py-2.5 px-2 text-center">Remove</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-50 text-xs font-medium">
                        {rateRows.map((row, idx) => (
                          <tr key={idx} className="hover:bg-gray-50/60 transition-colors">
                            <td className="py-2 px-3 font-bold text-gray-900">{row.name}</td>
                            <td className="py-2 px-2">
                              <input
                                type="text"
                                value={row.size}
                                onChange={(e) => handleUpdateRateRow(idx, 'size', e.target.value)}
                                className="w-24 px-2 py-1 bg-gray-50 border border-gray-200 rounded-lg text-xs font-semibold outline-none focus:ring-1 focus:ring-wa-teal"
                              />
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="number"
                                value={row.wholesaleRate}
                                onChange={(e) => handleUpdateRateRow(idx, 'wholesaleRate', e.target.value)}
                                className="w-20 px-2 py-1 bg-gray-50 border border-gray-200 rounded-lg text-xs font-bold text-gray-800 outline-none focus:ring-1 focus:ring-wa-teal"
                              />
                            </td>
                            <td className="py-2 px-2">
                              <input
                                type="number"
                                value={row.retailRate}
                                onChange={(e) => handleUpdateRateRow(idx, 'retailRate', e.target.value)}
                                className="w-20 px-2 py-1 bg-emerald-50/70 border border-emerald-200 rounded-lg text-xs font-black text-emerald-800 outline-none focus:ring-1 focus:ring-wa-teal"
                              />
                            </td>
                            <td className="py-2 px-2 text-center">
                              <button
                                onClick={() => setRateRows(prev => prev.filter((_, i) => i !== idx))}
                                className="text-gray-400 hover:text-rose-600 transition-colors p-1 cursor-pointer"
                              >
                                <Trash2 size={14} />
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* Customer Broadcast Note */}
                  <div className="pt-2">
                    <label className="text-[10px] font-black text-gray-400 uppercase tracking-widest block mb-1.5">
                      Broadcast Note (Visible to Customers)
                    </label>
                    <textarea
                      rows={2}
                      value={customNote}
                      onChange={(e) => setCustomNote(e.target.value)}
                      placeholder="e.g. Fresh Padma Hilsa limited catch, order today..."
                      className="w-full p-3 bg-gray-50 border border-gray-200 rounded-xl text-xs font-medium outline-none focus:ring-2 focus:ring-wa-teal/20"
                    />
                  </div>

                  {/* Save to Catalog Button */}
                  <div className="flex justify-end pt-2">
                    <button
                      onClick={handleSaveRatesToCatalog}
                      disabled={isSavingRates}
                      className="bg-gray-900 hover:bg-black text-white px-4 py-2 rounded-xl text-xs font-black uppercase tracking-wider flex items-center gap-1.5 transition-all active:scale-95 cursor-pointer"
                    >
                      {isSavingRates ? <RefreshCw size={14} className="animate-spin" /> : <Check size={14} />}
                      Sync Rates to Catalog
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Right: WhatsApp Broadcast Simulator (lg:col-span-5) */}
          <div className="lg:col-span-5 space-y-4">
            <div className="bg-white p-4 sm:p-6 rounded-3xl border border-gray-100 shadow-sm space-y-4">
              <div className="flex items-center justify-between pb-3 border-b border-gray-100">
                <div className="flex items-center gap-2">
                  <div className="w-8 h-8 rounded-xl bg-emerald-50 text-wa-teal flex items-center justify-center">
                    <Send size={16} />
                  </div>
                  <div>
                    <h4 className="font-black text-gray-900 text-sm">WhatsApp Broadcast Preview</h4>
                    <span className="text-[10px] font-bold text-emerald-600 uppercase tracking-wider">Anti-Ban Spintax</span>
                  </div>
                </div>

                <button
                  onClick={() => {
                    navigator.clipboard.writeText(generatedSpintax);
                    setIsCopiedTemplate(true);
                    setTimeout(() => setIsCopiedTemplate(false), 2000);
                  }}
                  className="px-3 py-1.5 bg-gray-100 hover:bg-gray-200 text-gray-800 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer active:scale-95"
                >
                  {isCopiedTemplate ? <Check size={14} className="text-emerald-600" /> : <Copy size={14} />}
                  {isCopiedTemplate ? 'Copied!' : 'Copy'}
                </button>
              </div>

              {/* Authentic WhatsApp Bubble Simulator */}
              <div className="bg-[#EFEAE2] p-4 rounded-2xl border border-gray-200/80 min-h-[350px] max-h-[500px] overflow-y-auto font-sans text-xs">
                <div className="bg-white p-3.5 rounded-2xl shadow-sm border border-gray-200/60 max-w-sm ml-auto space-y-2 leading-relaxed whitespace-pre-wrap text-gray-800">
                  {generatedSpintax || (
                    <span className="text-gray-400 italic">Adding fish items on the left will generate live Spintax template here...</span>
                  )}
                </div>
              </div>

              <div className="pt-2">
                <button
                  onClick={handleSaveAsCampaignTemplate}
                  disabled={isSavingTemplate || !generatedSpintax}
                  className="w-full bg-wa-teal hover:bg-emerald-600 disabled:opacity-50 text-white py-3 rounded-2xl font-black text-xs uppercase tracking-widest flex items-center justify-center gap-2 shadow-md shadow-wa-teal/15 transition-all cursor-pointer active:scale-95"
                >
                  {isSavingTemplate ? <RefreshCw size={16} className="animate-spin" /> : <Sparkles size={16} />}
                  Save to Campaign Templates
                </button>
              </div>
            </div>
          </div>
        </motion.div>
      )}

      {/* ========================================================================= */}
      {/* TAB 3: Hybrid Smart Order Builder                                         */}
      {/* ========================================================================= */}
      {activeSubTab === 'orders' && (
        <motion.div 
          key="orders"
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.25, ease: 'easeOut' }}
          className="grid grid-cols-1 xl:grid-cols-12 gap-5"
        >
          {/* Main Items & Form Area (xl:col-span-8) */}
          <div className="xl:col-span-8 space-y-5">
            {/* Customer Information Card */}
            <div className="bg-white p-4 sm:p-6 rounded-3xl border border-gray-100 shadow-sm space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-gray-100">
                <div>
                  <h3 className="text-base sm:text-lg font-black text-gray-900 flex items-center gap-2">
                    <Users size={18} className="text-indigo-600" /> Customer & Delivery Details
                  </h3>
                  <p className="text-xs text-gray-500 font-medium">Search existing client or enter new recipient information</p>
                </div>
                {selectedCustomer && (
                  <span className="px-3 py-1 bg-indigo-50 text-indigo-700 border border-indigo-200 rounded-full text-xs font-black">
                    Previous Due: ৳{selectedCustomer.previous_due || 0}
                  </span>
                )}
              </div>

              {/* Autocomplete Search Bar */}
              <div className="relative">
                <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400" size={16} />
                <input
                  type="text"
                  placeholder="Search existing customer by name or phone..."
                  value={customerSearch}
                  onChange={(e) => setCustomerSearch(e.target.value)}
                  className="w-full pl-10 pr-4 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-xs sm:text-sm font-medium outline-none focus:ring-2 focus:ring-wa-teal/20"
                />
                {isSearchingCust && (
                  <RefreshCw className="absolute right-3.5 top-1/2 -translate-y-1/2 animate-spin text-wa-teal" size={16} />
                )}

                {/* Dropdown Results */}
                {customerOptions.length > 0 && (
                  <div className="absolute z-20 left-0 right-0 top-full mt-1.5 bg-white rounded-2xl shadow-xl border border-gray-100 max-h-56 overflow-y-auto divide-y divide-gray-50">
                    {customerOptions.map(c => (
                      <div
                        key={c.id}
                        onClick={() => handleSelectCustomer(c)}
                        className="p-3 hover:bg-emerald-50/60 cursor-pointer transition-colors flex items-center justify-between text-xs"
                      >
                        <div>
                          <p className="font-bold text-gray-900">{c.name || 'Customer'}</p>
                          <p className="text-gray-500 text-[11px]">{c.number} {c.address ? `• ${c.address}` : ''}</p>
                        </div>
                        <div className="text-right">
                          <span className="text-[10px] font-black text-rose-500 block">Due: ৳{c.previous_due || 0}</span>
                          <span className="text-[10px] font-bold text-wa-teal">Select ➔</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Customer Inputs Grid */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <div>
                  <label className="text-[10px] font-black text-gray-400 uppercase tracking-widest block mb-1">Customer Name</label>
                  <input
                    type="text"
                    value={orderCustomerName}
                    onChange={(e) => setOrderCustomerName(e.target.value)}
                    placeholder="Enter name"
                    className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-xl text-xs sm:text-sm font-medium outline-none focus:ring-1 focus:ring-wa-teal"
                  />
                </div>

                <div>
                  <label className="text-[10px] font-black text-gray-400 uppercase tracking-widest block mb-1">Phone / WhatsApp *</label>
                  <input
                    type="text"
                    value={orderCustomerPhone}
                    onChange={(e) => setOrderCustomerPhone(e.target.value)}
                    placeholder="01XXXXXXXXX"
                    className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-xl text-xs sm:text-sm font-bold text-gray-900 outline-none focus:ring-1 focus:ring-wa-teal"
                  />
                </div>

                <div>
                  <label className="text-[10px] font-black text-gray-400 uppercase tracking-widest block mb-1">Delivery Address</label>
                  <input
                    type="text"
                    value={orderShippingAddress}
                    onChange={(e) => setOrderShippingAddress(e.target.value)}
                    placeholder="House, Road, Area..."
                    className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-xl text-xs sm:text-sm font-medium outline-none focus:ring-1 focus:ring-wa-teal"
                  />
                </div>

                <div>
                  <label className="text-[10px] font-black text-gray-400 uppercase tracking-widest block mb-1">Previous Due (৳)</label>
                  <input
                    type="number"
                    value={orderPreviousDue}
                    onChange={(e) => setOrderPreviousDue(e.target.value)}
                    placeholder="0"
                    className="w-full px-3 py-2 bg-rose-50/60 border border-rose-200 rounded-xl text-xs sm:text-sm font-bold text-rose-700 outline-none focus:ring-1 focus:ring-rose-400"
                  />
                </div>
              </div>
            </div>

            {/* Fish Items Selection & Hybrid Cutting */}
            <div className="bg-white p-4 sm:p-6 rounded-3xl border border-gray-100 shadow-sm space-y-4">
              <div className="flex items-center justify-between pb-3 border-b border-gray-100">
                <div>
                  <h3 className="text-base sm:text-lg font-black text-gray-900 flex items-center gap-2">
                    <Scale size={18} className="text-wa-teal" /> Fish Items & Cutting Selection
                  </h3>
                  <p className="text-xs text-gray-500 font-medium">Configure gross weight, rates, and cut styles independently per fish</p>
                </div>
                <button
                  onClick={() => handleOpenFishPicker(null)}
                  className="bg-wa-teal hover:bg-emerald-600 text-white px-3 sm:px-4 py-2 rounded-xl text-xs font-black uppercase tracking-wider flex items-center gap-1.5 transition-all shadow-sm active:scale-95 cursor-pointer"
                >
                  <Plus size={15} /> Add Fish
                </button>
              </div>

              {/* Items Card List */}
              <div className="space-y-4">
                {orderItems.map((item, idx) => {
                  const itemTotal = Math.round((item.grossWeightKg || 0) * (item.pricePerKg || 0));
                  const isCutting = item.cutStyle !== 'whole';
                  const foundStyle = CUT_STYLES.find(c => c.id === item.cutStyle);
                  const lossPct = item.cutStyle === 'custom' ? item.customLossPct : (foundStyle ? foundStyle.loss : 0);
                  const netWeight = Math.max(0, (item.grossWeightKg || 0) * (1 - lossPct / 100));

                  return (
                    <div 
                      key={item.id}
                      className="bg-gray-50/70 p-4 sm:p-5 rounded-2xl sm:rounded-3xl border border-gray-200/80 space-y-3.5 hover:border-emerald-200 transition-colors"
                    >
                      {/* Item Header */}
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-gray-200/60">
                        <div className="flex items-center gap-2">
                          <span className="w-6 h-6 rounded-full bg-wa-teal/10 text-wa-teal text-xs font-black flex items-center justify-center">
                            {idx + 1}
                          </span>
                          <span className="font-black text-gray-900 text-sm sm:text-base">{item.name}</span>
                          <button
                            onClick={() => handleOpenFishPicker(idx)}
                            className="px-2 py-0.5 bg-white hover:bg-gray-100 text-wa-teal border border-emerald-200 rounded-lg text-[10px] font-bold transition-all cursor-pointer ml-1"
                          >
                            🔄 Switch Fish
                          </button>
                        </div>

                        {orderItems.length > 1 && (
                          <button
                            onClick={() => handleRemoveOrderItem(idx)}
                            className="text-gray-400 hover:text-rose-600 self-end sm:self-auto p-1 cursor-pointer"
                            title="Remove"
                          >
                            <Trash2 size={16} />
                          </button>
                        )}
                      </div>

                      {/* Weight, Price & Item Total (3-column responsive grid) */}
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div>
                          <label className="text-[10px] font-black text-gray-400 uppercase tracking-widest block mb-1">
                            Gross Weight (kg)
                          </label>
                          <input
                            type="number"
                            step="0.1"
                            min="0.1"
                            value={item.grossWeightKg || ''}
                            onChange={(e) => handleUpdateItem(idx, { grossWeightKg: parseFloat(e.target.value) || 0 })}
                            className="w-full px-3 py-2 bg-white border border-gray-200 rounded-xl text-xs sm:text-sm font-bold text-gray-900 outline-none focus:ring-1 focus:ring-wa-teal"
                          />
                        </div>

                        <div>
                          <label className="text-[10px] font-black text-gray-400 uppercase tracking-widest block mb-1">
                            Price Rate (৳/kg)
                          </label>
                          <input
                            type="number"
                            value={item.pricePerKg || ''}
                            onChange={(e) => handleUpdateItem(idx, { pricePerKg: parseFloat(e.target.value) || 0 })}
                            className="w-full px-3 py-2 bg-white border border-gray-200 rounded-xl text-xs sm:text-sm font-bold text-gray-900 outline-none focus:ring-1 focus:ring-wa-teal"
                          />
                        </div>

                        <div>
                          <label className="text-[10px] font-black text-gray-400 uppercase tracking-widest block mb-1">
                            Item Total (৳)
                          </label>
                          <div className="w-full px-3 py-2 bg-emerald-50 border border-emerald-200 rounded-xl text-xs sm:text-sm font-black text-emerald-800 flex items-center justify-between">
                            <span>৳{itemTotal.toLocaleString()}</span>
                            <span className="text-[10px] font-semibold text-emerald-600">Total</span>
                          </div>
                        </div>
                      </div>

                      {/* Cutting Preferences Box */}
                      <div className="bg-white p-3 rounded-2xl border border-gray-200/70 space-y-2.5">
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                          <label className="flex items-center gap-2 cursor-pointer text-xs font-black text-gray-800">
                            <input
                              type="checkbox"
                              checked={isCutting}
                              onChange={(e) => {
                                handleUpdateItem(idx, {
                                  cutStyle: e.target.checked ? 'steaks' : 'whole',
                                  customLossPct: e.target.checked ? 15 : 0
                                });
                              }}
                              className="w-4 h-4 text-wa-teal rounded focus:ring-wa-teal"
                            />
                            <span>Requires Cutting & Dressing</span>
                          </label>

                          {isCutting && (
                            <span className="text-[11px] font-black text-amber-700 bg-amber-50 px-2.5 py-0.5 rounded-full border border-amber-200">
                              📉 {lossPct}% Dressing Loss ➔ Net: {netWeight.toFixed(2)} kg
                            </span>
                          )}
                        </div>

                        {/* Cut Styles Selector Pills */}
                        {isCutting && (
                          <div className="flex flex-wrap items-center gap-1.5 pt-1">
                            {CUT_STYLES.filter(c => c.id !== 'whole').map(style => (
                              <button
                                key={style.id}
                                type="button"
                                onClick={() => handleUpdateItem(idx, { 
                                  cutStyle: style.id, 
                                  customLossPct: style.loss 
                                })}
                                className={`px-2.5 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer ${
                                  item.cutStyle === style.id
                                    ? 'bg-wa-teal text-white shadow-sm'
                                    : 'bg-gray-100 hover:bg-gray-200 text-gray-700'
                                }`}
                              >
                                {style.label} ({style.desc})
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Extra Charges Section */}
              <div className="pt-4 border-t border-gray-100 space-y-3">
                <label className="text-[10px] font-black text-gray-400 uppercase tracking-widest block">
                  Packaging & Delivery Options
                </label>

                {/* Packaging Selector Pills */}
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => handlePackagingTypeChange('thermal')}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                      packagingType === 'thermal' ? 'bg-wa-teal text-white shadow-sm' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                    }`}
                  >
                    🧊 Thermocol Cooler (৳120)
                  </button>
                  <button
                    type="button"
                    onClick={() => handlePackagingTypeChange('icebox')}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                      packagingType === 'icebox' ? 'bg-wa-teal text-white shadow-sm' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                    }`}
                  >
                    📦 Standard Ice Box (৳80)
                  </button>
                  <button
                    type="button"
                    onClick={() => handlePackagingTypeChange('poly')}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                      packagingType === 'poly' ? 'bg-wa-teal text-white shadow-sm' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                    }`}
                  >
                    🛍️ Poly Bag (৳30)
                  </button>
                  <button
                    type="button"
                    onClick={() => handlePackagingTypeChange('none')}
                    className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                      packagingType === 'none' ? 'bg-wa-teal text-white shadow-sm' : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                    }`}
                  >
                    None (৳0)
                  </button>
                </div>

                {/* Additional Charges Grid */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2">
                  <div>
                    <label className="text-[10px] font-black text-gray-400 uppercase tracking-widest block mb-1">Packaging Fee (৳)</label>
                    <input
                      type="number"
                      value={packagingCharge}
                      onChange={(e) => setPackagingCharge(e.target.value)}
                      className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-xl text-xs sm:text-sm font-semibold outline-none focus:ring-1 focus:ring-wa-teal"
                    />
                  </div>

                  <div>
                    <label className="text-[10px] font-black text-gray-400 uppercase tracking-widest block mb-1">Home Delivery (৳)</label>
                    <input
                      type="number"
                      value={deliveryCharge}
                      onChange={(e) => setDeliveryCharge(e.target.value)}
                      className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-xl text-xs sm:text-sm font-semibold outline-none focus:ring-1 focus:ring-wa-teal"
                    />
                  </div>

                  <div>
                    <label className="text-[10px] font-black text-gray-400 uppercase tracking-widest block mb-1">Discount (৳)</label>
                    <input
                      type="number"
                      value={discount}
                      onChange={(e) => setDiscount(e.target.value)}
                      className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-xl text-xs sm:text-sm font-semibold outline-none focus:ring-1 focus:ring-wa-teal"
                    />
                  </div>
                </div>

                {/* Notes */}
                <div className="pt-2">
                  <label className="text-[10px] font-black text-gray-400 uppercase tracking-widest block mb-1">Order Notes / Instructions</label>
                  <input
                    type="text"
                    value={orderNotes}
                    onChange={(e) => setOrderNotes(e.target.value)}
                    placeholder="e.g. Cut steaks thin, pack with ice..."
                    className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-xl text-xs sm:text-sm font-medium outline-none focus:ring-1 focus:ring-wa-teal"
                  />
                </div>
              </div>
            </div>
          </div>

          {/* Right: Sticky Summary & Checkout Card (xl:col-span-4) */}
          <div className="xl:col-span-4 space-y-4">
            <div className="bg-white p-5 sm:p-6 rounded-3xl border border-gray-100 shadow-xl space-y-4 sticky top-6">
              <div className="pb-3 border-b border-gray-100 flex items-center justify-between">
                <h3 className="font-black text-gray-900 text-base sm:text-lg flex items-center gap-2">
                  <Receipt size={18} className="text-wa-teal" /> Order Summary
                </h3>
                <span className="text-[10px] font-black uppercase tracking-wider text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200">
                  {orderItems.length} Items
                </span>
              </div>

              {/* Ledger Breakdown */}
              <div className="space-y-2.5 text-xs">
                <div className="flex justify-between items-center text-gray-600">
                  <span>Fish Subtotal</span>
                  <span className="font-bold text-gray-900">৳{(calculatedSummary?.fishSubtotal || 0).toLocaleString()}</span>
                </div>
                <div className="flex justify-between items-center text-gray-600">
                  <span>Packaging Fee</span>
                  <span className="font-bold text-gray-900">+ ৳{packagingCharge || 0}</span>
                </div>
                <div className="flex justify-between items-center text-gray-600">
                  <span>Delivery Charge</span>
                  <span className="font-bold text-gray-900">+ ৳{deliveryCharge || 0}</span>
                </div>
                {parseFloat(discount) > 0 && (
                  <div className="flex justify-between items-center text-emerald-600 font-bold">
                    <span>Discount</span>
                    <span>- ৳{discount}</span>
                  </div>
                )}
                
                <div className="pt-2 border-t border-gray-100 flex justify-between items-center text-sm font-black text-gray-900">
                  <span>Current Bill Total</span>
                  <span>৳{(calculatedSummary?.currentBillAmount || 0).toLocaleString()}</span>
                </div>

                {parseFloat(orderPreviousDue) > 0 && (
                  <div className="flex justify-between items-center text-rose-600 font-bold">
                    <span>Previous Balance Due</span>
                    <span>+ ৳{orderPreviousDue}</span>
                  </div>
                )}

                <div className="p-3 bg-gray-50 rounded-2xl border border-gray-200/70 space-y-2">
                  <div className="flex justify-between items-center text-sm font-black text-gray-900">
                    <span>Total Payable</span>
                    <span className="text-base text-wa-teal">৳{(calculatedSummary?.grandTotalAmount || 0).toLocaleString()}</span>
                  </div>

                  <div className="flex items-center justify-between gap-2 pt-1 border-t border-gray-200/60">
                    <span className="text-xs font-bold text-gray-600">Amount Received (৳):</span>
                    <input
                      type="number"
                      value={amountPaid}
                      onChange={(e) => setAmountPaid(e.target.value)}
                      className="w-24 px-2 py-1 bg-white border border-gray-300 rounded-lg text-xs font-black text-gray-900 text-right outline-none focus:ring-1 focus:ring-wa-teal"
                    />
                  </div>

                  <div className="flex justify-between items-center text-xs font-black pt-1 border-t border-gray-200/60">
                    <span className="text-gray-500 uppercase tracking-widest text-[10px]">Net Balance Due:</span>
                    <span className={`text-sm ${
                      (calculatedSummary?.currentDueAmount || 0) > 0 ? 'text-rose-600' : 'text-emerald-600'
                    }`}>
                      ৳{(calculatedSummary?.currentDueAmount || 0).toLocaleString()}
                    </span>
                  </div>
                </div>
              </div>

              {/* Action Buttons with clear concise subtitles */}
              <div className="space-y-2.5 pt-2">
                {/* Button 1: Create Order in OMS Only */}
                <button
                  type="button"
                  disabled={isCreatingOrder}
                  onClick={() => handleCreateOMSOrder(false)}
                  className="w-full bg-slate-900 hover:bg-black text-white p-3 rounded-2xl transition-all shadow-md active:scale-95 cursor-pointer disabled:opacity-50 text-left"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs sm:text-sm font-black flex items-center gap-2">
                      <ShoppingBag size={16} className="text-emerald-400" />
                      Create OMS Order
                    </span>
                    {isCreatingOrder && <RefreshCw size={14} className="animate-spin text-white" />}
                  </div>
                  <p className="text-[10px] text-gray-400 font-medium mt-0.5">
                    Records in OMS and due ledger; no memo sent
                  </p>
                </button>

                {/* Button 2: Create Order & Send 1-Click WhatsApp Memo */}
                <button
                  type="button"
                  disabled={isCreatingOrder}
                  onClick={() => handleCreateOMSOrder(true)}
                  className="w-full bg-wa-teal hover:bg-emerald-600 text-white p-3 rounded-2xl transition-all shadow-lg shadow-wa-teal/20 active:scale-95 cursor-pointer disabled:opacity-50 text-left"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs sm:text-sm font-black flex items-center gap-2">
                      <Send size={16} className="text-white" />
                      Create & Send Memo
                    </span>
                    {isCreatingOrder && <RefreshCw size={14} className="animate-spin text-white" />}
                  </div>
                  <p className="text-[10px] text-emerald-100 font-medium mt-0.5">
                    Saves order in OMS and sends WhatsApp memo instantly
                  </p>
                </button>
              </div>

              {/* Created Order Notification & Memo Preview */}
              {createdOrderResult && (
                <div className="bg-[#EFEAE2] p-4 rounded-2xl border border-gray-200 space-y-3">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-black text-emerald-800">✅ Order #{createdOrderResult.order.id} Ready!</span>
                    <button
                      onClick={handleSendWhatsAppMemoDirect}
                      disabled={isSendingMemo}
                      className="px-2.5 py-1 bg-wa-teal text-white rounded-lg text-[10px] font-black hover:bg-emerald-600 transition-all cursor-pointer flex items-center gap-1"
                    >
                      {isSendingMemo ? <RefreshCw size={12} className="animate-spin" /> : <Send size={12} />} Send Memo
                    </button>
                  </div>
                  <div className="bg-white p-3 rounded-xl shadow-xs text-[11px] whitespace-pre-wrap text-gray-800 leading-relaxed max-h-48 overflow-y-auto">
                    {createdOrderResult.memoText}
                  </div>
                </div>
              )}
            </div>
          </div>
        </motion.div>
      )}

      {/* ========================================================================= */}
      {/* TAB 4: Customer Due Ledger & Recovery                                     */}
      {/* ========================================================================= */}
      {activeSubTab === 'dues' && (
        <motion.div 
          key="dues"
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.25, ease: 'easeOut' }}
          className="space-y-4"
        >
          {/* Controls Bar */}
          <div className="bg-white p-3 sm:p-4 rounded-2xl border border-gray-100 shadow-sm flex flex-col sm:flex-row gap-3 items-center justify-between">
            <div className="relative w-full sm:w-80">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" size={16} />
              <input
                type="text"
                placeholder="Search by customer name or phone..."
                value={dueSearch}
                onChange={(e) => setDueSearch(e.target.value)}
                className="w-full pl-9 pr-4 py-2 bg-gray-50 border-none rounded-xl focus:ring-2 focus:ring-wa-teal/20 text-xs sm:text-sm outline-none font-medium"
              />
            </div>

            <div className="flex items-center gap-2 self-end sm:self-auto">
              <span className="text-xs font-bold text-gray-500">Total Outstanding:</span>
              <span className="text-sm sm:text-base font-black text-rose-600 bg-rose-50 px-3 py-1 rounded-xl border border-rose-200">
                ৳{totalOutstanding.toLocaleString()}
              </span>
            </div>
          </div>

          {/* Dues Table Container */}
          <div className="bg-white rounded-3xl border border-gray-100 shadow-sm overflow-hidden">
            {isLoadingDues ? (
              <div className="p-12 text-center">
                <div className="w-10 h-10 border-4 border-wa-teal border-t-transparent rounded-full animate-spin mx-auto mb-3" />
                <p className="text-gray-500 font-bold text-sm">Loading due ledger...</p>
              </div>
            ) : filteredDues.length === 0 ? (
              <div className="p-12 text-center space-y-2">
                <Receipt size={32} className="mx-auto text-gray-300" />
                <h4 className="text-base font-black text-gray-800">No Outstanding Dues</h4>
                <p className="text-xs text-gray-400">All customer accounts are clear, or no customers matched your search query.</p>
              </div>
            ) : (
              <div className="overflow-x-auto modern-scrollbar pb-2">
                <table className="w-full text-left border-collapse min-w-[700px]">
                  <thead>
                    <tr className="bg-gray-50/70 border-b border-gray-100 text-[10px] font-black text-gray-400 uppercase tracking-widest">
                      <th className="py-3 px-4">Customer</th>
                      <th className="py-3 px-4">Phone Number</th>
                      <th className="py-3 px-4">Address</th>
                      <th className="py-3 px-4">Last Purchase</th>
                      <th className="py-3 px-4 text-right">Balance Due</th>
                      <th className="py-3 px-4 text-center">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-50 text-xs font-medium">
                    {filteredDues.map(c => (
                      <tr key={c.id} className="hover:bg-gray-50/60 transition-colors">
                        <td className="py-3 px-4">
                          <div className="flex items-center gap-2.5">
                            <div className="w-8 h-8 rounded-full bg-indigo-50 text-indigo-600 font-black flex items-center justify-center text-xs border border-indigo-100">
                              {(c.name || 'C')[0]}
                            </div>
                            <div>
                              <p className="font-bold text-gray-900">{c.name || 'Customer'}</p>
                              {c.company_name && <p className="text-[10px] text-gray-400">{c.company_name}</p>}
                            </div>
                          </div>
                        </td>
                        <td className="py-3 px-4 font-bold text-gray-700">{c.number}</td>
                        <td className="py-3 px-4 text-gray-500 max-w-xs truncate">{c.company_name || 'No address provided'}</td>
                        <td className="py-3 px-4 text-gray-400 text-[11px]">{c.last_purchase ? new Date(c.last_purchase).toLocaleDateString('en-US') : 'N/A'}</td>
                        <td className="py-3 px-4 text-right">
                          <span className="text-sm font-black text-rose-600">
                            ৳{parseFloat(String(c.previous_due || 0)).toLocaleString()}
                          </span>
                        </td>
                        <td className="py-3 px-4 text-center">
                          <button
                            onClick={() => handleSendPaymentReminder(c)}
                            disabled={sendingReminderId === c.id}
                            className="bg-emerald-50 hover:bg-emerald-100 text-wa-teal border border-emerald-200 px-3 py-1.5 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5 mx-auto active:scale-95 cursor-pointer disabled:opacity-50"
                          >
                            {sendingReminderId === c.id ? (
                              <RefreshCw size={13} className="animate-spin text-wa-teal" />
                            ) : (
                              <MessageSquare size={13} />
                            )}
                            Send Reminder
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </motion.div>
      )}

      {/* ========================================================================= */}
      {/* MODAL 1: Interactive Searchable Fish Picker (SelectFishModal)            */}
      {/* ========================================================================= */}
      <AnimatePresence>
        {isSelectFishModalOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-950/60 backdrop-blur-md">
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              className="bg-white rounded-3xl shadow-2xl border border-gray-100 max-w-2xl w-full max-h-[85vh] flex flex-col overflow-hidden"
            >
              {/* Modal Header */}
              <div className="p-4 sm:p-5 border-b border-gray-100 flex items-center justify-between">
                <div className="flex items-center gap-2.5">
                  <div className="w-9 h-9 rounded-2xl bg-emerald-50 text-wa-teal flex items-center justify-center">
                    <Fish size={20} />
                  </div>
                  <div>
                    <h3 className="font-black text-gray-900 text-base sm:text-lg">Select Fish for Order</h3>
                    <p className="text-xs text-gray-400">Choose from catalog or add a custom unlisted variety</p>
                  </div>
                </div>
                <button
                  onClick={() => setIsSelectFishModalOpen(false)}
                  className="w-8 h-8 rounded-full bg-gray-100 hover:bg-gray-200 text-gray-600 flex items-center justify-center transition-colors cursor-pointer"
                >
                  <X size={16} />
                </button>
              </div>

              {/* Modal Search & Filter Chips */}
              <div className="p-4 border-b border-gray-100 space-y-3 bg-gray-50/60">
                <div className="relative">
                  <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-400" size={16} />
                  <input
                    type="text"
                    placeholder="Search by fish name (e.g. Hilsa, Salmon, Rohu, Chital)..."
                    value={selectFishSearch}
                    onChange={(e) => setSelectFishSearch(e.target.value)}
                    autoFocus
                    className="w-full pl-10 pr-4 py-2.5 bg-white border border-gray-200 rounded-xl text-xs sm:text-sm font-medium outline-none focus:ring-2 focus:ring-wa-teal/20"
                  />
                  {selectFishSearch && (
                    <button
                      onClick={() => setSelectFishSearch('')}
                      className="absolute right-3.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 text-xs"
                    >
                      <X size={14} />
                    </button>
                  )}
                </div>

                {/* Category Chips */}
                <div className="flex items-center gap-1.5 overflow-x-auto modern-scrollbar pb-1 text-xs">
                  {['all', 'Hilsa', 'Rohu', 'Catla', 'Chital', 'Boal', 'Prawn'].map(cat => (
                    <button
                      key={cat}
                      onClick={() => setFishCategoryFilter(cat)}
                      className={`px-3 py-1 rounded-lg font-bold transition-all whitespace-nowrap cursor-pointer ${
                        fishCategoryFilter === cat ? 'bg-wa-teal text-white shadow-xs' : 'bg-white text-gray-600 hover:bg-gray-200 border border-gray-200/80'
                      }`}
                    >
                      {cat === 'all' ? 'All Varieties' : cat}
                    </button>
                  ))}
                </div>
              </div>

              {/* Modal Body: Scrollable Fish Grid */}
              <div className="p-4 overflow-y-auto space-y-2 flex-1 scrollbar-thin">
                {catalogProducts
                  .filter(p => {
                    const matchText = p.name.toLowerCase().includes(selectFishSearch.toLowerCase());
                    if (!matchText) return false;
                    if (fishCategoryFilter !== 'all') {
                      return p.name.toLowerCase().includes(fishCategoryFilter.toLowerCase());
                    }
                    return true;
                  })
                  .map(product => {
                    const parsed = parseRate(product.price);
                    return (
                      <div
                        key={product.id}
                        onClick={() => handleSelectProductForOrder(product)}
                        className="p-3 bg-white hover:bg-emerald-50/70 border border-gray-200/80 hover:border-emerald-300 rounded-2xl cursor-pointer transition-all flex items-center justify-between group shadow-xs hover:shadow-sm"
                      >
                        <div className="flex items-center gap-3">
                          <div className="w-10 h-10 rounded-xl bg-emerald-50 text-wa-teal flex items-center justify-center flex-shrink-0 group-hover:scale-105 transition-transform">
                            <Fish size={20} />
                          </div>
                          <div>
                            <h4 className="font-black text-gray-900 text-sm">{product.name}</h4>
                            <p className="text-[11px] font-semibold text-gray-400">Size: {parsed.size} • Stock: {product.stock_quantity} kg</p>
                          </div>
                        </div>

                        <div className="text-right">
                          <span className="text-sm font-black text-wa-teal block">৳{parsed.retail} <span className="text-[10px] font-normal text-gray-400">/kg</span></span>
                          <span className="text-[10px] font-bold text-emerald-700 opacity-0 group-hover:opacity-100 transition-opacity">
                            Select ➔
                          </span>
                        </div>
                      </div>
                    );
                  })}

                {catalogProducts.length === 0 && (
                  <p className="text-center py-6 text-xs text-gray-400 font-bold">No fish products found in catalog</p>
                )}
              </div>

              {/* Modal Footer */}
              <div className="p-4 border-t border-gray-100 bg-gray-50/80 flex items-center justify-between">
                <button
                  onClick={handleAddCustomFishRow}
                  className="text-xs font-black text-wa-teal hover:underline flex items-center gap-1 cursor-pointer"
                >
                  <Plus size={14} /> + Add Custom Fish (Not in Catalog)
                </button>
                <button
                  onClick={() => setIsSelectFishModalOpen(false)}
                  className="px-4 py-1.5 bg-gray-200 hover:bg-gray-300 text-gray-800 rounded-xl text-xs font-bold transition-all cursor-pointer"
                >
                  Close
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* ========================================================================= */}
      {/* MODAL 2: Add New Fish to Catalog Modal                                   */}
      {/* ========================================================================= */}
      <AnimatePresence>
        {showAddProductModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-950/60 backdrop-blur-md">
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              className="bg-white rounded-3xl shadow-2xl border border-gray-100 max-w-md w-full p-5 sm:p-6 space-y-4"
            >
              <div className="flex items-center justify-between pb-3 border-b border-gray-100">
                <div className="flex items-center gap-2">
                  <div className="w-8 h-8 rounded-xl bg-emerald-50 text-wa-teal flex items-center justify-center">
                    <Plus size={18} />
                  </div>
                  <h3 className="font-black text-gray-900 text-base">Add Fish to Catalog</h3>
                </div>
                <button
                  onClick={() => setShowAddProductModal(false)}
                  className="w-7 h-7 rounded-full bg-gray-100 hover:bg-gray-200 text-gray-600 flex items-center justify-center cursor-pointer"
                >
                  <X size={14} />
                </button>
              </div>

              <form onSubmit={handleAddFishToCatalog} className="space-y-3.5">
                <div>
                  <label className="text-[10px] font-black text-gray-400 uppercase tracking-widest block mb-1">
                    Fish Item Name *
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Fresh Padma Hilsa, Sweetwater Rohu..."
                    value={newFishName}
                    onChange={(e) => setNewFishName(e.target.value)}
                    className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-xl text-xs sm:text-sm font-bold text-gray-900 outline-none focus:ring-1 focus:ring-wa-teal"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="text-[10px] font-black text-gray-400 uppercase tracking-widest block mb-1">
                      Retail Price (৳/kg) *
                    </label>
                    <input
                      type="number"
                      required
                      placeholder="850"
                      value={newFishPrice}
                      onChange={(e) => setNewFishPrice(e.target.value)}
                      className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-xl text-xs sm:text-sm font-black text-emerald-700 outline-none focus:ring-1 focus:ring-wa-teal"
                    />
                  </div>

                  <div>
                    <label className="text-[10px] font-black text-gray-400 uppercase tracking-widest block mb-1">
                      Initial Stock (kg)
                    </label>
                    <input
                      type="number"
                      placeholder="20"
                      value={newFishStock}
                      onChange={(e) => setNewFishStock(e.target.value)}
                      className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-xl text-xs sm:text-sm font-medium outline-none focus:ring-1 focus:ring-wa-teal"
                    />
                  </div>
                </div>

                <div className="pt-3 flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowAddProductModal(false)}
                    className="px-4 py-2 bg-gray-100 hover:bg-gray-200 text-gray-700 rounded-xl text-xs font-bold transition-all cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isAddingFish}
                    className="px-5 py-2 bg-wa-teal hover:bg-emerald-600 text-white rounded-xl text-xs font-black uppercase tracking-wider flex items-center gap-1.5 transition-all shadow-md shadow-wa-teal/15 active:scale-95 cursor-pointer disabled:opacity-50"
                  >
                    {isAddingFish ? <RefreshCw size={14} className="animate-spin" /> : <Plus size={14} />}
                    Save to Catalog
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

    </div>
  );
};

export default FishBusinessView;
