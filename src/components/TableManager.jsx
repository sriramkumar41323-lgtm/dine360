import { useState, useEffect, useCallback } from 'react';
import { supabase } from '../supabaseClient'; 
import { QRCodeCanvas } from 'qrcode.react';

const DEFAULT_WEBSITE_URL = 'https://royal-spice-website-weld.vercel.app';

const ipcRenderer = typeof window !== 'undefined' && window.require ? window.require('electron').ipcRenderer : null;

const TableManager = ({ restaurantId, onNavigate }) => {
  const [tables, setTables] = useState([]);
  const [openTickets, setOpenTickets] = useState([]);
  const [tableName, setTableName] = useState('');
  const [capacity, setCapacity] = useState(4);
  const [section, setSection] = useState('Main Dining');
  const [isLoading, setIsLoading] = useState(false);
  const [isAdding, setIsAdding] = useState(false);

  // Edit Table State
  const [editingTable, setEditingTable] = useState(null);
  const [editTableName, setEditTableName] = useState('');
  const [editCapacity, setEditCapacity] = useState(4);
  const [editSection, setEditSection] = useState('Main Dining');
  const [isSavingEdit, setIsSavingEdit] = useState(false);

  // Website URL for QR codes (loaded per restaurant from Supabase restaurants.website_url)
  const [websiteUrl, setWebsiteUrl] = useState(DEFAULT_WEBSITE_URL);
  const [websiteUrlInput, setWebsiteUrlInput] = useState(DEFAULT_WEBSITE_URL);
  const [isSavingWebsiteUrl, setIsSavingWebsiteUrl] = useState(false);

  // Effective Restaurant ID (strictly isolated per logged-in restaurant)
  const effectiveResId = restaurantId || localStorage.getItem('dine360_restaurant_id') || '';

  // Table status must match the Floor Plan: a table is Occupied when it has an
  // open ticket/order, even if restaurant_tables.status still says Empty.
  // (That column is not updated when orders are placed, so it cannot be trusted alone.)
  const fetchOpenTickets = useCallback(async () => {
    let loadedTickets = [];
    try {
      let res;
      if (ipcRenderer && ipcRenderer.invoke) {
        res = await ipcRenderer.invoke('get-open-tickets');
      } else if (window.electronAPI && window.electronAPI.getOpenTickets) {
        res = await window.electronAPI.getOpenTickets();
      }
      if (res && res.success) loadedTickets = res.tickets || [];
      else if (Array.isArray(res)) loadedTickets = res;
      else if (res && Array.isArray(res.tickets)) loadedTickets = res.tickets;
    } catch (err) {
      console.warn('Could not load local open tickets:', err);
    }

    if (effectiveResId) {
      try {
        const { data: dbOrders } = await supabase
          .from('restaurant_orders')
          .select('*')
          .eq('restaurant_id', effectiveResId)
          .in('status', ['Pending', 'pending', 'KOT_Printed', 'kot_printed']);
        if (dbOrders && dbOrders.length > 0) {
          const dineInOrders = dbOrders.filter(o => {
            const oType = String(o.order_type || 'Dine-In').trim().toLowerCase();
            return Boolean(o.table_id) && oType !== 'takeaway' && oType !== 'delivery' && oType !== 'pre-order';
          });
          loadedTickets = [
            ...loadedTickets,
            ...dineInOrders.map(o => ({
              ticket_id: o.id,
              table_id: o.table_id,
              table_number: o.table_name,
              status: 'occupied',
              created_at: o.created_at
            }))
          ];
        }
      } catch (err) {
        console.warn('Could not load QR orders for table status:', err);
      }
    }
    setOpenTickets(loadedTickets);
  }, [effectiveResId]);

  const getDisplayStatus = useCallback((table) => {
    const cleanName = String(table.table_name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const nameDigits = String(table.table_name || '').replace(/\D+/g, '');
    const matches = openTickets.filter(t => {
      if (!t.table_number && !t.table_id) return false;
      const openName = String(t.table_number || '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const openDigits = String(t.table_number || '').replace(/\D+/g, '');
      return (
        (t.table_id && String(t.table_id).trim() === String(table.id).trim()) ||
        (openName && openName === cleanName) ||
        (nameDigits && openDigits && nameDigits === openDigits)
      );
    });
    if (matches.length > 0) {
      return matches.some(m => m.status === 'bill_printed') ? 'Bill Printed' : 'Occupied';
    }
    if (String(table.status || '').toLowerCase() === 'reserved') return 'Reserved';
    return 'Empty';
  }, [openTickets]);

  const fetchRestaurantWebsiteUrl = useCallback(async () => {
    if (!effectiveResId) return;
    try {
      const { data } = await supabase
        .from('restaurants')
        .select('website_url')
        .eq('restaurant_id', effectiveResId)
        .maybeSingle();
      const resolved = (data?.website_url || '').trim() || DEFAULT_WEBSITE_URL;
      setWebsiteUrl(resolved);
      setWebsiteUrlInput(resolved);
    } catch (err) {
      console.warn('Could not load restaurant website_url:', err);
    }
  }, [effectiveResId]);

  const fetchTables = useCallback(async () => {
    if (!effectiveResId) {
      setTables([]);
      return;
    }
    setIsLoading(true);
    try {
      const { data, error } = await supabase
        .from('restaurant_tables')
        .select('*')
        .eq('restaurant_id', effectiveResId)
        .order('created_at', { ascending: true });
      
      if (error) {
        console.error("Error fetching tables:", error);
        setTables([]);
      } else if (data && data.length > 0) {
        // Sort tables naturally so Table - 1, Table - 2 ... Table - 21 are in order
        const sorted = [...data].sort((a, b) => {
          const numA = parseInt((a.table_name || '').replace(/\D/g, ''), 10);
          const numB = parseInt((b.table_name || '').replace(/\D/g, ''), 10);
          if (!isNaN(numA) && !isNaN(numB)) return numA - numB;
          return (a.table_name || '').localeCompare(b.table_name || '', undefined, { numeric: true });
        });
        setTables(sorted);
      } else {
        setTables([]);
      }
    } catch (err) {
      console.error("Failed to fetch tables:", err);
    } finally {
      setIsLoading(false);
    }
  }, [effectiveResId]);

  useEffect(() => {
    if (!effectiveResId) return;
    const initTimer = setTimeout(() => {
      fetchTables();
      fetchOpenTickets();
      fetchRestaurantWebsiteUrl();
    }, 0);

    const channel = supabase
      .channel(`table-manager-changes-${effectiveResId}`)
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'restaurant_tables',
        filter: `restaurant_id=eq.${effectiveResId}`
      }, () => {
        fetchTables();
      })
      .subscribe();

    const ordersChannel = supabase
      .channel(`table-manager-orders-${effectiveResId}`)
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'restaurant_orders',
        filter: `restaurant_id=eq.${effectiveResId}`
      }, () => {
        fetchOpenTickets();
      })
      .subscribe();

    return () => {
      clearTimeout(initTimer);
      supabase.removeChannel(channel);
      supabase.removeChannel(ordersChannel);
    };
  }, [effectiveResId, fetchTables, fetchOpenTickets, fetchRestaurantWebsiteUrl]);

  const handleSaveWebsiteUrl = async (e) => {
    e.preventDefault();
    if (!effectiveResId) return;
    const cleanUrl = websiteUrlInput.trim().replace(/\/+$/, '') || DEFAULT_WEBSITE_URL;
    setIsSavingWebsiteUrl(true);
    try {
      const { error } = await supabase
        .from('restaurants')
        .update({ website_url: cleanUrl, updated_at: new Date().toISOString() })
        .eq('restaurant_id', effectiveResId);
      if (error) throw error;
      setWebsiteUrl(cleanUrl);
      setWebsiteUrlInput(cleanUrl);
      alert('QR Website URL updated for this restaurant!');
    } catch (err) {
      alert('Error updating website URL: ' + err.message);
    } finally {
      setIsSavingWebsiteUrl(false);
    }
  };

  const handleAddTable = async (e) => {
    e.preventDefault();
    if (!tableName.trim()) return;
    if (!effectiveResId) {
      alert('Restaurant ID missing. Please sign in again.');
      return;
    }

    setIsAdding(true);
    try {
      const { error } = await supabase
        .from('restaurant_tables')
        .insert([
          { restaurant_id: effectiveResId, table_name: tableName.trim(), seating_capacity: capacity, section }
        ])
        .select();

      if (error) {
        if (error.code === '23505') {
          alert(`Table "${tableName.trim()}" already exists! Please use a unique name.`);
        } else {
          alert("Error adding table: " + error.message);
        }
      } else {
        setTableName('');
        fetchTables(); 
      }
    } catch (err) {
      alert("Error adding table: " + err.message);
    } finally {
      setIsAdding(false);
    }
  };

  const handleDeleteTable = async (tableId, name) => {
    if (!window.confirm(name ? `Are you sure you want to remove "${name}"?` : "Are you sure you want to remove this table?")) return;

    try {
      const { error } = await supabase
        .from('restaurant_tables')
        .delete()
        .eq('id', tableId);

      if (error) {
        alert("Error deleting table: " + error.message);
      } else {
        fetchTables();
      }
    } catch (err) {
      alert("Failed to delete table: " + err.message);
    }
  };

  const handleStartEdit = (table) => {
    setEditingTable(table);
    setEditTableName(table.table_name || '');
    setEditCapacity(Number(table.seating_capacity) || 4);
    setEditSection(table.section || 'Main Dining');
  };

  const handleSaveEdit = async (e) => {
    e.preventDefault();
    if (!editTableName.trim()) return;

    setIsSavingEdit(true);
    try {
      const { error } = await supabase
        .from('restaurant_tables')
        .update({
          table_name: editTableName.trim(),
          seating_capacity: editCapacity,
          section: editSection,
          updated_at: new Date().toISOString()
        })
        .eq('id', editingTable.id);

      if (error) {
        alert("Error updating table: " + error.message);
      } else {
        setEditingTable(null);
        fetchTables();
      }
    } catch (err) {
      alert("Failed to update table: " + err.message);
    } finally {
      setIsSavingEdit(false);
    }
  };

  return (
    <div className="p-6 h-full overflow-y-auto bg-slate-100 text-slate-900 min-h-screen">
      <div className="max-w-6xl mx-auto">
        
        {/* Header with Back Button */}
        <div className="flex justify-between items-center mb-6">
          <h2 className="text-2xl font-bold text-slate-800 flex items-center gap-2">
            <span className="text-orange-500">❖</span> Manage Tables & QR Codes
          </h2>
          
          <button 
            onClick={() => onNavigate('pos')}
            className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-xs font-semibold shadow transition-all flex items-center gap-1.5 cursor-pointer"
          >
            ← Back to POS
          </button>
        </div>
        
        {/* Connected Website URL for QR Codes */}
        <div className="bg-white border border-slate-200 p-4 rounded-xl shadow-xs mb-6">
          <form onSubmit={handleSaveWebsiteUrl} className="flex flex-wrap gap-3 items-end">
            <div className="flex-1 min-w-[260px] flex flex-col gap-1">
              <label className="text-xs font-semibold text-slate-600 uppercase tracking-wider">
                Restaurant Website URL (Used for Table QR Codes)
              </label>
              <input
                type="url"
                placeholder="https://your-restaurant.vercel.app"
                value={websiteUrlInput}
                onChange={(e) => setWebsiteUrlInput(e.target.value)}
                className="bg-slate-50 border border-slate-300 text-slate-900 p-2 rounded-lg text-sm focus:outline-none focus:border-orange-500 font-mono"
                required
              />
            </div>
            <button
              type="submit"
              disabled={isSavingWebsiteUrl}
              className="bg-slate-900 hover:bg-slate-800 disabled:opacity-50 text-white px-5 py-2.5 rounded-lg text-xs font-bold shadow-xs transition-all cursor-pointer"
            >
              {isSavingWebsiteUrl ? 'Saving...' : 'Save Website URL'}
            </button>
          </form>
        </div>

        {/* Table Add Form */}
        <div className="bg-white border border-slate-200 p-6 rounded-xl shadow-sm mb-8">
          <form onSubmit={handleAddTable} className="flex flex-wrap gap-4 items-end">
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-semibold text-slate-600 uppercase tracking-wider">Table Name</label>
              <input 
                type="text" 
                placeholder="e.g., Table 01, VIP-A" 
                value={tableName} 
                onChange={(e) => setTableName(e.target.value)} 
                className="bg-slate-50 border border-slate-300 text-slate-900 p-2.5 rounded-lg w-64 placeholder-slate-400 focus:outline-none focus:border-orange-500" 
                required 
              />
            </div>
            
            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-semibold text-slate-600 uppercase tracking-wider">Capacity</label>
              <select 
                value={capacity} 
                onChange={(e) => setCapacity(Number(e.target.value))} 
                className="bg-slate-50 border border-slate-300 text-slate-900 p-2.5 rounded-lg focus:outline-none focus:border-orange-500 cursor-pointer"
              >
                <option value={2}>2 Seater</option>
                <option value={4}>4 Seater</option>
                <option value={6}>6 Seater</option>
                <option value={8}>8 Seater</option>
                <option value={10}>10+ Seater</option>
              </select>
            </div>

            <div className="flex flex-col gap-1.5">
              <label className="text-xs font-semibold text-slate-600 uppercase tracking-wider">Section</label>
              <select 
                value={section} 
                onChange={(e) => setSection(e.target.value)} 
                className="bg-slate-50 border border-slate-300 text-slate-900 p-2.5 rounded-lg focus:outline-none focus:border-orange-500 cursor-pointer"
              >
                <option value="Main Dining">Main Dining</option>
                <option value="AC Hall">AC Hall</option>
                <option value="Outdoor / Terrace">Outdoor / Terrace</option>
                <option value="VIP Section">VIP Section</option>
              </select>
            </div>
            
            <button 
              type="submit" 
              disabled={isAdding}
              className="bg-gradient-to-r from-orange-500 to-amber-500 hover:from-orange-600 hover:to-amber-600 disabled:opacity-50 text-slate-950 px-6 py-2.5 rounded-lg font-bold shadow-md transition-all h-[46px] cursor-pointer flex items-center gap-2"
            >
              {isAdding ? 'Adding...' : '+ Add New Table'}
            </button>
          </form>
        </div>

        {/* Generated Tables Grid */}
        {isLoading ? (
          <div className="text-center py-16 text-slate-400 text-sm">
            Loading tables...
          </div>
        ) : tables.length === 0 ? (
          <div className="text-center py-16 bg-white border border-dashed border-slate-300 rounded-2xl">
            <p className="text-slate-500 font-medium text-base mb-1">No tables added yet</p>
            <p className="text-slate-400 text-xs">Enter a table name above and click "+ Add New Table" to generate your first QR code.</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-6">
            {tables.map(table => (
              <div key={table.id} className="bg-white border border-slate-200 p-5 rounded-xl shadow-sm flex flex-col items-center hover:shadow-md transition-shadow relative overflow-hidden group">
                <div className="absolute top-0 left-0 w-full h-1 bg-gradient-to-r from-orange-500 to-amber-500"></div>
                
                {/* Action Buttons: Edit & Delete Table */}
                <div className="absolute top-3 right-3 flex items-center gap-1 z-10">
                  <button
                    type="button"
                    onClick={() => handleStartEdit(table)}
                    className="text-slate-400 hover:text-blue-600 bg-slate-50 hover:bg-blue-50 p-1.5 rounded-full transition-colors cursor-pointer shadow-xs"
                    title="Edit Table Name / Capacity / Section"
                  >
                    ✏️
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeleteTable(table.id, table.table_name)}
                    className="text-slate-400 hover:text-red-600 bg-slate-50 hover:bg-red-50 p-1.5 rounded-full transition-colors cursor-pointer shadow-xs"
                    title="Delete Table"
                  >
                    🗑️
                  </button>
                </div>

                <h3 className="font-bold text-lg mb-4 text-slate-800 pr-14">{table.table_name}</h3>
                
                <div className="bg-slate-50 p-3 rounded-xl border border-slate-100 shadow-inner mb-4">
                  <QRCodeCanvas 
                    value={`${websiteUrl.replace(/\/+$/, '')}/?table_id=${table.id}&res_id=${table.restaurant_id || effectiveResId}`} 
                    size={140} 
                    level="H"
                  />
                </div>
                
                <div className="w-full flex justify-between items-center px-2 mt-1">
                  <p className="text-xs text-slate-500 font-medium">Capacity: <span className="text-slate-800 font-bold">{table.seating_capacity}</span></p>
                  <p className={`text-xs font-bold px-2 py-1 rounded-full border ${
                    getDisplayStatus(table) === 'Occupied'
                      ? 'bg-orange-50 text-orange-700 border-orange-200'
                      : getDisplayStatus(table) === 'Bill Printed'
                        ? 'bg-blue-50 text-blue-700 border-blue-200'
                        : getDisplayStatus(table) === 'Reserved'
                          ? 'bg-purple-50 text-purple-700 border-purple-200'
                          : 'bg-emerald-50 text-emerald-600 border-emerald-200'
                  }`}>
                    {getDisplayStatus(table)}
                  </p>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Edit Table Modal */}
        {editingTable && (
          <div className="fixed inset-0 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-fade-in">
            <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full p-6 border border-slate-200">
              <div className="flex justify-between items-center border-b border-slate-100 pb-3 mb-5">
                <h3 className="text-lg font-bold text-slate-900 flex items-center gap-2">
                  <span>✏️</span> Edit Table Details
                </h3>
                <button
                  type="button"
                  onClick={() => setEditingTable(null)}
                  className="p-1 rounded-lg text-slate-400 hover:text-slate-600 hover:bg-slate-100 text-lg font-bold"
                >
                  ✕
                </button>
              </div>

              <form onSubmit={handleSaveEdit} className="space-y-4">
                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1.5">
                    Table Name / Number
                  </label>
                  <input
                    type="text"
                    value={editTableName}
                    onChange={(e) => setEditTableName(e.target.value)}
                    required
                    placeholder="e.g. Table 01, VIP-1"
                    className="w-full bg-slate-50 border border-slate-300 text-slate-900 px-3.5 py-2.5 rounded-xl text-sm focus:outline-none focus:border-orange-500 focus:ring-1 focus:ring-orange-500 font-semibold"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1.5">
                    Seating Capacity
                  </label>
                  <select
                    value={editCapacity}
                    onChange={(e) => setEditCapacity(Number(e.target.value))}
                    className="w-full bg-slate-50 border border-slate-300 text-slate-900 px-3.5 py-2.5 rounded-xl text-sm focus:outline-none focus:border-orange-500 focus:ring-1 focus:ring-orange-500 font-semibold cursor-pointer"
                  >
                    <option value={2}>2 Seater</option>
                    <option value={4}>4 Seater</option>
                    <option value={6}>6 Seater</option>
                    <option value={8}>8 Seater</option>
                    <option value={10}>10+ Seater</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-slate-600 mb-1.5">
                    Section
                  </label>
                  <select
                    value={editSection}
                    onChange={(e) => setEditSection(e.target.value)}
                    className="w-full bg-slate-50 border border-slate-300 text-slate-900 px-3.5 py-2.5 rounded-xl text-sm focus:outline-none focus:border-orange-500 focus:ring-1 focus:ring-orange-500 font-semibold cursor-pointer"
                  >
                    <option value="Main Dining">Main Dining</option>
                    <option value="AC Hall">AC Hall</option>
                    <option value="Outdoor / Terrace">Outdoor / Terrace</option>
                    <option value="VIP Section">VIP Section</option>
                  </select>
                </div>

                <div className="pt-3 flex gap-3">
                  <button
                    type="button"
                    onClick={() => setEditingTable(null)}
                    className="flex-1 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-xl text-xs transition-colors cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isSavingEdit}
                    className="flex-1 py-2.5 bg-gradient-to-r from-orange-500 to-amber-500 hover:from-orange-600 hover:to-amber-600 text-slate-950 font-black rounded-xl text-xs shadow-md transition-all cursor-pointer disabled:opacity-50"
                  >
                    {isSavingEdit ? 'Saving...' : 'Save Changes'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

      </div>
    </div>
  );
};

export default TableManager;