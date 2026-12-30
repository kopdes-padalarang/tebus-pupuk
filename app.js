(() => {
  const cfg = window.SIPUPUK_CONFIG || {};
  const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true }
  });

  if (window.pdfjsLib) {
    pdfjsLib.GlobalWorkerOptions.workerSrc =
      'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  }

  const FERTILIZERS = ['UREA', 'NPK'];
  const QUEUE_KEY = 'sipupuk_pending_queue_v1';

  let currentUser = null;
  let currentProfile = null;
  let realtimeChannel = null;
  let activeMT = 'MT1';
  let tahunAktif = Number(cfg.TAHUN_AKTIF || 2026);
  let isSyncingQueue = false;

  let mtMap = {};          // { MT1: { id, tgl_mulai, tgl_selesai, ... } }
  let stokRows = [];       // dari tabel stok_pupuk
  let monitoringRows = []; // dari view v_monitoring_pengawas
  let petaniCache = [];    // dari tabel petani
  let transaksiRows = [];  // dari transaksi_penebusan
  let mutasiRows = [];     // dari mutasi_stok
  let parsedPdfRows = [];

  const el = (id) => document.getElementById(id);

  function escapeHtml(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sanitizeCsvCell(val) {
    const str = String(val ?? '');
    const safe = /^[=+\-@\t\r]/.test(str) ? `'${str}` : str;
    return `"${safe.replace(/"/g, '""')}"`;
  }

  function debounce(fn, delay = 200) {
    let timer = null;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), delay);
    };
  }

  function setButtonLoading(btn, isLoading, loadingText = 'Memproses...') {
    if (!btn) return;
    if (isLoading) {
      if (!btn.dataset.origText) btn.dataset.origText = btn.innerHTML;
      btn.disabled = true;
      btn.classList.add('opacity-60', 'cursor-not-allowed');
      btn.innerHTML = escapeHtml(loadingText);
    } else {
      btn.disabled = false;
      btn.classList.remove('opacity-60', 'cursor-not-allowed');
      if (btn.dataset.origText) btn.innerHTML = btn.dataset.origText;
    }
  }

  function fmtKg(n) {
    return Number(n || 0).toLocaleString('id-ID', { maximumFractionDigits: 2 });
  }

  function parseIdNumber(str) {
    if (!str) return 0;
    const s = String(str).trim().replace(/\./g, '').replace(',', '.');
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
  }

  function formatDateID(dateStr) {
    if (!dateStr) return '-';
    const d = new Date(dateStr.includes('T') ? dateStr : dateStr + 'T00:00:00');
    if (Number.isNaN(d.getTime())) return '-';
    return d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  function diffDaysFromToday(dateStr) {
    if (!dateStr) return null;
    const parts = dateStr.split('-').map(Number);
    if (parts.length !== 3) return null;
    const targetUtc = Date.UTC(parts[0], parts[1] - 1, parts[2]);
    const now = new Date();
    const todayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
    return Math.ceil((targetUtc - todayUtc) / 86400000);
  }

  function isNetworkError(message = '') {
    return /fetch|network|failed to fetch|load failed|offline|timeout|abort/i.test(message);
  }

  function showToast(message, type = 'success') {
    const container = el('toast-container');
    if (!container) return;
    const colors = {
      success: 'bg-emerald-700 text-white border-emerald-600',
      error: 'bg-red-600 text-white border-red-500',
      warning: 'bg-amber-500 text-white border-amber-400'
    };
    const toast = document.createElement('div');
    toast.className = `pointer-events-auto px-4 py-3 rounded-xl shadow-lg border text-sm font-medium transition-all duration-300 transform translate-y-2 opacity-0 ${colors[type] || colors.success}`;
    toast.textContent = String(message ?? '');
    container.appendChild(toast);
    requestAnimationFrame(() => toast.classList.remove('translate-y-2', 'opacity-0'));
    setTimeout(() => {
      toast.classList.add('opacity-0', 'translate-y-2');
      setTimeout(() => toast.remove(), 300);
    }, 3400);
  }

  let confirmCallback = null;
  function showConfirm(title, message, onOk) {
    el('confirm-title').textContent = title;
    el('confirm-message').textContent = message;
    el('confirm-modal').classList.remove('hidden');
    el('confirm-modal').classList.add('flex');
    confirmCallback = onOk;
  }
  function closeConfirmModal() {
    el('confirm-modal').classList.add('hidden');
    el('confirm-modal').classList.remove('flex');
    confirmCallback = null;
  }
  el('confirm-cancel').addEventListener('click', closeConfirmModal);
  el('confirm-ok').addEventListener('click', async () => {
    const cb = confirmCallback;
    closeConfirmModal();
    if (cb) await cb();
  });

  function buatIdempotencyKey(petaniId, mtId, jenisPupuk) {
    const r = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return `tebus:${petaniId}:${mtId}:${jenisPupuk}:${r}`;
  }

  function terapkanHakAksesUI(role) {
    const isAdmin = role === 'admin';
    document.querySelectorAll('[data-role="admin-only"]').forEach((node) => {
      node.style.display = isAdmin ? '' : 'none';
    });
    el('roleBadge').textContent = isAdmin ? 'ADMIN' : 'PENGAWAS';
  }

  // ==================== NAVIGATION ====================
  window.switchTab = function switchTab(tabName) {
    if (currentProfile?.role !== 'admin' && tabName !== 'dashboard') {
      tabName = 'dashboard';
    }
    document.querySelectorAll('.tab-content').forEach((s) => s.classList.add('hidden'));
    const target = el(`tab-${tabName}`);
    if (target) target.classList.remove('hidden');
    document.querySelectorAll('.nav-tab').forEach((btn) => {
      if (btn.dataset.tab === tabName) {
        btn.classList.add('tab-active');
        btn.classList.remove('tab-inactive');
      } else {
        btn.classList.remove('tab-active');
        btn.classList.add('tab-inactive');
      }
    });
  };

  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => window.switchTab(btn.dataset.tab));
  });

  // ==================== AUTH & INIT ====================
  async function loadProfileAndInit(user) {
    currentUser = user;
    const { data: profile, error } = await sb
      .from('profiles')
      .select('id, kios_id, nama_lengkap, role')
      .eq('id', user.id)
      .single();

    if (error || !profile) {
      el('loginError').textContent = 'Profil user belum ada di public.profiles: ' + (error?.message || 'Tidak ditemukan');
      el('loginError').classList.remove('hidden');
      await sb.auth.signOut();
      return;
    }

    currentProfile = profile;
    el('authScreen').classList.add('hidden');
    el('appScreen').classList.remove('hidden');
    el('headerSubtitle').textContent = `${profile.nama_lengkap} • KDKMP Padalarang`;
    terapkanHakAksesUI(profile.role);
    window.switchTab('dashboard');

    await muatSemuaData();
    if (profile.role === 'admin') await sinkronkanAntrean();
    mulaiRealtimeSync(profile.kios_id);
  }

  async function muatSemuaData() {
    await Promise.all([loadMusimTanam(), loadStok(), loadMonitoring()]);
    if (currentProfile.role === 'admin') {
      await Promise.all([loadPetaniCache(), loadTransaksi(), loadMutasi()]);
    }
    renderAll();
  }

  async function loadMusimTanam() {
    const { data, error } = await sb
      .from('musim_tanam')
      .select('*')
      .eq('kios_id', currentProfile.kios_id)
      .eq('tahun', tahunAktif);
    if (error) return showToast('Gagal memuat jadwal MT: ' + error.message, 'error');
    mtMap = {};
    (data || []).forEach((m) => { mtMap[m.kode_mt] = m; });
  }

  async function loadStok() {
    const { data, error } = await sb
      .from('stok_pupuk')
      .select('*')
      .eq('kios_id', currentProfile.kios_id)
      .order('jenis_pupuk');
    if (error) return showToast('Gagal memuat stok: ' + error.message, 'error');
    stokRows = data || [];
  }

  async function loadMonitoring() {
    let query = sb
      .from('v_monitoring_pengawas')
      .select('*')
      .eq('tahun', tahunAktif)
      .eq('kode_mt', activeMT);

    if (currentProfile?.kios_id) {
      query = query.eq('kios_id', currentProfile.kios_id);
    }

    let { data, error } = await query;
    if (error && /kios_id/i.test(error.message)) {
      const fallback = await sb
        .from('v_monitoring_pengawas')
        .select('*')
        .eq('tahun', tahunAktif)
        .eq('kode_mt', activeMT);
      data = fallback.data;
      error = fallback.error;
    }

    if (error) return showToast('Gagal memuat monitoring: ' + error.message, 'error');
    monitoringRows = data || [];
  }

  async function loadPetaniCache() {
    const { data, error } = await sb
      .from('petani')
      .select('id, nik, nama, kelompok_tani, luas_tanam_ha')
      .eq('kios_id', currentProfile.kios_id)
      .order('nama');
    if (error) return showToast('Gagal memuat data petani: ' + error.message, 'error');
    petaniCache = data || [];
  }

  async function loadTransaksi() {
    const mtIds = Object.values(mtMap).map((m) => m.id).filter(Boolean);
    let query = sb
      .from('transaksi_penebusan')
      .select('id, created_at, petani_id, jenis_pupuk, jumlah_tebus_kg, dari_gudang_kg, dari_cadangan_kg, alokasi_ke_cadangan_kg, catatan, musim_tanam_id')
      .eq('kios_id', currentProfile.kios_id)
      .order('created_at', { ascending: false })
      .limit(200);

    if (mtIds.length) {
      query = query.in('musim_tanam_id', mtIds);
    }

    const { data, error } = await query;
    if (error) return showToast('Gagal memuat transaksi: ' + error.message, 'error');
    transaksiRows = data || [];
  }

  async function loadMutasi() {
    const { data, error } = await sb
      .from('mutasi_stok')
      .select('*')
      .eq('kios_id', currentProfile.kios_id)
      .order('created_at', { ascending: false })
      .limit(200);
    if (error) return showToast('Gagal memuat mutasi stok: ' + error.message, 'error');
    mutasiRows = data || [];
  }

  function buildPetaniSummary() {
    const map = {};
    monitoringRows.forEach((r) => {
      if (!map[r.petani_id]) {
        map[r.petani_id] = {
          id: r.petani_id,
          nik: r.nik || '',
          nama: r.nama || '',
          kelompok: r.kelompok_tani || 'TANPA KELOMPOK',
          u: { kuota: 0, terpakai: 0, sisa: 0 },
          n: { kuota: 0, terpakai: 0, sisa: 0 }
        };
      }
      const p = map[r.petani_id];
      if (!FERTILIZERS.includes(r.jenis_pupuk)) return;
      const target = r.jenis_pupuk === 'UREA' ? p.u : p.n;
      target.kuota += Number(r.kuota_kg || 0);
      target.terpakai += Number(r.terpakai_kg || 0);
      target.sisa += Number(r.sisa_kuota_kg || 0);
    });

    return Object.values(map).map((p) => {
      const totalKuota = p.u.kuota + p.n.kuota;
      const totalTerpakai = p.u.terpakai + p.n.terpakai;
      const totalSisa = p.u.sisa + p.n.sisa;
      let status = 'BELUM';
      if (totalKuota > 0 && totalSisa <= 0) status = 'LUNAS';
      else if (totalTerpakai > 0 && totalSisa > 0) status = 'SEBAGIAN';
      return { ...p, totalKuota, totalTerpakai, totalSisa, status };
    });
  }

  // ==================== RENDER ALL ====================
  function renderAll() {
    document.querySelectorAll('.active-mt-label').forEach((n) => {
      n.textContent = activeMT.replace('MT', 'MT ');
    });
    el('header-mt-select').value = activeMT;

    const summaryList = buildPetaniSummary();
    renderDashboard(summaryList);
    if (currentProfile.role === 'admin') {
      renderTransaksiPanel(summaryList);
      renderPetaniTable(summaryList);
      renderMutasiTable();
      renderSeasonSettings();
    }
    updateQueueBadge();
  }

  function renderDashboard(summaryList) {
    const colorMap = {
      UREA: { border: 'border-blue-200', badge: 'bg-blue-100 text-blue-700', text: 'text-blue-700' },
      NPK: { border: 'border-emerald-200', badge: 'bg-emerald-100 text-emerald-700', text: 'text-emerald-700' }
    };

    let totalCadanganKg = 0;
    let totalKeluarKg = 0;
    monitoringRows.forEach((r) => { totalKeluarKg += Number(r.terpakai_kg || 0); });

    el('fertilizer-summary-grid').innerHTML = FERTILIZERS.map((jenis) => {
      const s = stokRows.find((x) => x.jenis_pupuk === jenis) || { stok_gudang_kg: 0, stok_cadangan_kg: 0 };
      const gudangKg = Number(s.stok_gudang_kg || 0);
      const cadKg = Number(s.stok_cadangan_kg || 0);
      totalCadanganKg += cadKg;
      const karung = Math.floor(gudangKg / 50);
      const c = colorMap[jenis];
      return `
        <div class="bg-white rounded-2xl p-5 border ${c.border} shadow-sm flex flex-col gap-3">
          <div class="flex items-center justify-between">
            <span class="px-2.5 py-1 rounded-lg text-xs font-bold ${c.badge}">${escapeHtml(jenis)}</span>
            <span class="text-xs text-slate-500">1 Karung = 50 kg</span>
          </div>
          <div class="grid grid-cols-2 gap-3 pt-1">
            <div>
              <div class="text-[11px] text-slate-500 font-medium">Stok Gudang</div>
              <div class="text-xl font-bold text-slate-800">${karung} krg</div>
              <div class="text-xs ${c.text} font-semibold">${fmtKg(gudangKg)} kg</div>
            </div>
            <div class="border-l border-slate-100 pl-3">
              <div class="text-[11px] text-amber-700 font-medium">Stok Cadangan</div>
              <div class="text-xl font-bold text-amber-600">${fmtKg(cadKg)} kg</div>
              <div class="text-xs text-slate-400">Eceran siap salur</div>
            </div>
          </div>
        </div>
      `;
    }).join('');

    const totalPetani = summaryList.length;
    const totalLunas = summaryList.filter((p) => p.status === 'LUNAS').length;
    const belumLunas = summaryList.filter((p) => p.status !== 'LUNAS' && p.totalKuota > 0);
    const pct = totalPetani > 0 ? Math.round((totalLunas / totalPetani) * 100) : 0;

    el('stat-total-petani').textContent = `${totalPetani} Petani`;
    el('stat-total-luas').textContent = `${[...new Set(summaryList.map((p) => p.kelompok))].length} Kelompok Tani`;
    el('stat-keluar-total-kg').textContent = `${fmtKg(totalKeluarKg)} kg`;
    el('stat-keluar-total-karung').textContent = `Setara ${(totalKeluarKg / 50).toFixed(1)} karung (50 kg)`;
    el('stat-cadangan-total-kg').textContent = `${fmtKg(totalCadanganKg)} kg`;
    el('stat-petani-lunas').textContent = `${totalLunas} / ${totalPetani}`;
    el('stat-petani-bar').style.width = `${pct}%`;

    // Season Banner
    const mtObj = mtMap[activeMT];
    const banner = el('season-banner');
    const navBadge = el('nav-alert-badge');
    if (mtObj) {
      const daysLeft = diffDaysFromToday(mtObj.tgl_selesai);
      if (daysLeft !== null && daysLeft <= 60 && daysLeft >= 0 && belumLunas.length > 0) {
        navBadge.textContent = belumLunas.length;
        navBadge.classList.remove('hidden');
        banner.className = 'rounded-2xl p-4 sm:p-5 border border-amber-300 bg-amber-50 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm';
        banner.innerHTML = `
          <div>
            <div class="font-bold text-amber-900 text-sm sm:text-base">PERINGATAN 2 BULAN TERAKHIR: Sisa ${daysLeft} hari menuju akhir ${escapeHtml(activeMT)}!</div>
            <p class="text-xs text-amber-800 mt-1">Periode: ${escapeHtml(formatDateID(mtObj.tgl_mulai))} s/d ${escapeHtml(formatDateID(mtObj.tgl_selesai))}. Terdapat <strong>${belumLunas.length} petani</strong> yang belum menebus lunas.</p>
          </div>
          ${currentProfile.role === 'admin' ? `<button onclick="window.switchTab('pengaturan')" class="px-3.5 py-2 bg-white border border-amber-300 text-amber-800 rounded-xl text-xs font-semibold hover:bg-amber-100 transition whitespace-nowrap">Atur Jadwal MT</button>` : ''}
        `;
      } else if (daysLeft !== null && daysLeft < 0) {
        navBadge.classList.add('hidden');
        banner.className = 'rounded-2xl p-4 sm:p-5 border border-red-200 bg-red-50 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm';
        banner.innerHTML = `
          <div>
            <div class="font-bold text-red-800 text-sm sm:text-base">${escapeHtml(activeMT)} Telah Berakhir (${Math.abs(daysLeft)} hari yang lalu)</div>
            <p class="text-xs text-red-700 mt-1">Periode: ${escapeHtml(formatDateID(mtObj.tgl_mulai))} s/d ${escapeHtml(formatDateID(mtObj.tgl_selesai))}. Terdapat <strong>${belumLunas.length} petani</strong> belum lunas.</p>
          </div>
        `;
      } else {
        navBadge.classList.add('hidden');
        banner.className = 'rounded-2xl p-4 sm:p-5 border border-emerald-200 bg-emerald-50 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm';
        banner.innerHTML = `
          <div>
            <div class="font-bold text-emerald-900 text-sm sm:text-base">${escapeHtml(activeMT)} Sedang Berjalan (Sisa ${daysLeft ?? '-'} hari lagi)</div>
            <p class="text-xs text-emerald-700 mt-1">Periode: ${escapeHtml(formatDateID(mtObj.tgl_mulai))} s/d ${escapeHtml(formatDateID(mtObj.tgl_selesai))}. Peringatan otomatis aktif jika sisa waktu &le; 60 hari.</p>
          </div>
        `;
      }
    } else {
      navBadge.classList.add('hidden');
      banner.className = 'rounded-2xl p-4 border border-slate-200 bg-white text-xs text-slate-600';
      banner.textContent = `Jadwal ${activeMT} tahun ${tahunAktif} belum diatur.`;
    }

    // Dropdown Kelompok Tani
    const groups = [...new Set(summaryList.map((p) => p.kelompok))].sort();
    const selDash = el('dash-filter-kelompok');
    const prevVal = selDash.value;
    selDash.innerHTML = `<option value="ALL">Semua Kelompok</option>` + groups.map((g) => `<option value="${escapeHtml(g)}">${escapeHtml(g)}</option>`).join('');
    if (groups.includes(prevVal)) selDash.value = prevVal;

    // Rekap per Kelompok Tani
    const grpMap = {};
    summaryList.forEach((p) => {
      if (!grpMap[p.kelompok]) {
        grpMap[p.kelompok] = { kelompok: p.kelompok, count: 0, kuota: 0, terpakai: 0, sisa: 0, belumLunas: 0 };
      }
      grpMap[p.kelompok].count += 1;
      grpMap[p.kelompok].kuota += p.totalKuota;
      grpMap[p.kelompok].terpakai += p.totalTerpakai;
      grpMap[p.kelompok].sisa += p.totalSisa;
      if (p.status !== 'LUNAS' && p.totalKuota > 0) grpMap[p.kelompok].belumLunas += 1;
    });

    el('rekap-kelompok-body').innerHTML = Object.values(grpMap)
      .sort((a, b) => a.kelompok.localeCompare(b.kelompok))
      .map((g) => `
        <tr class="hover:bg-slate-50">
          <td class="px-5 py-3 font-semibold text-slate-800">${escapeHtml(g.kelompok)}</td>
          <td class="px-4 py-3 text-right">${g.count}</td>
          <td class="px-4 py-3 text-right">${fmtKg(g.kuota)}</td>
          <td class="px-4 py-3 text-right">${fmtKg(g.terpakai)}</td>
          <td class="px-4 py-3 text-right font-bold text-slate-800">${fmtKg(g.sisa)}</td>
          <td class="px-4 py-3 text-right ${g.belumLunas > 0 ? 'text-amber-700 font-bold' : 'text-emerald-700'}">${g.belumLunas}</td>
        </tr>
      `).join('') || `<tr><td colspan="6" class="px-5 py-6 text-center text-xs text-slate-400">Belum ada data kuota di ${escapeHtml(activeMT)}.</td></tr>`;

    // Tabel Monitoring Detail
    const q = (el('warning-search').value || '').toLowerCase();
    const fKel = el('dash-filter-kelompok').value;
    const fSt = el('dash-filter-status').value;
    const [sortField, sortDir] = el('dash-sort').value.split(':');

    const filtered = summaryList
      .filter((p) => {
        if (fKel !== 'ALL' && p.kelompok !== fKel) return false;
        if (fSt === 'BELUM_LUNAS' && p.status === 'LUNAS') return false;
        if (['BELUM', 'SEBAGIAN', 'LUNAS'].includes(fSt) && p.status !== fSt) return false;
        if (q && !(p.nama.toLowerCase().includes(q) || p.nik.includes(q))) return false;
        return true;
      })
      .sort((a, b) => {
        if (sortField === 'sisa') return sortDir === 'desc' ? b.totalSisa - a.totalSisa : a.totalSisa - b.totalSisa;
        const valA = String(a[sortField] || '');
        const valB = String(b[sortField] || '');
        return sortDir === 'asc' ? valA.localeCompare(valB) : valB.localeCompare(valA);
      });

    const isAdmin = currentProfile.role === 'admin';
    el('warning-table-body').innerHTML = filtered.map((p) => {
      let badge = '<span class="px-2.5 py-1 rounded-full text-xs font-semibold bg-red-100 text-red-700">Belum</span>';
      if (p.status === 'SEBAGIAN') badge = '<span class="px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-100 text-amber-800">Sebagian</span>';
      if (p.status === 'LUNAS') badge = '<span class="px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-800">Lunas</span>';
      return `
        <tr class="hover:bg-slate-50">
          <td class="px-4 py-3 text-xs text-slate-600">${escapeHtml(p.kelompok)}</td>
          <td class="px-4 py-3">
            <div class="font-semibold text-slate-800">${escapeHtml(p.nama)}</div>
            <div class="text-[11px] font-mono text-slate-400">${escapeHtml(p.nik)}</div>
          </td>
          <td class="px-3 py-3 text-right font-medium text-blue-700">${fmtKg(p.u.sisa)} kg</td>
          <td class="px-3 py-3 text-right font-medium text-emerald-700">${fmtKg(p.n.sisa)} kg</td>
          <td class="px-3 py-3 text-center">${badge}</td>
          ${isAdmin ? `<td class="px-4 py-3 text-right"><button type="button" data-quick-tebus="${escapeHtml(p.id)}" class="px-3 py-1.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 rounded-lg text-xs font-semibold transition">Tebus</button></td>` : ''}
        </tr>
      `;
    }).join('') || `<tr><td colspan="${isAdmin ? 6 : 5}" class="px-5 py-8 text-center text-xs text-slate-400">Tidak ada petani yang cocok.</td></tr>`;

    if (isAdmin) {
      el('warning-table-body').querySelectorAll('[data-quick-tebus]').forEach((btn) => {
        btn.addEventListener('click', () => window.quickTebus(btn.dataset.quickTebus));
      });
    }
  }

  // ==================== TRANSAKSI PANEL ====================
  function renderTransaksiPanel() {
    const jenis = el('tx-jenis').value;
    const s = stokRows.find((x) => x.jenis_pupuk === jenis) || { stok_cadangan_kg: 0 };
    el('tx-cadangan-jenis').textContent = jenis;
    el('tx-cadangan-badge').textContent = `${fmtKg(s.stok_cadangan_kg)} kg`;
    updateTxPetaniInfo();

    const fJenis = el('filter-tx-jenis').value;
    const list = transaksiRows.filter((t) => fJenis === 'ALL' || t.jenis_pupuk === fJenis);
    el('tx-history-body').innerHTML = list.map((t) => {
      const p = petaniCache.find((x) => x.id === t.petani_id);
      const sumberBadge = Number(t.dari_cadangan_kg) > 0 && Number(t.dari_gudang_kg) === 0
        ? '<span class="px-2 py-0.5 rounded bg-amber-100 text-amber-800 text-xs font-medium">Dari Cadangan</span>'
        : '<span class="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 text-xs font-medium">Dari Gudang</span>' +
          (Number(t.alokasi_ke_cadangan_kg) > 0 ? `<div class="text-[11px] text-amber-700 mt-0.5">+${fmtKg(t.alokasi_ke_cadangan_kg)} kg ke Cadangan</div>` : '');
      return `
        <tr class="hover:bg-slate-50">
          <td class="px-4 py-3 text-xs text-slate-500 whitespace-nowrap">${escapeHtml(formatDateID(t.created_at))}</td>
          <td class="px-4 py-3">
            <div class="font-medium text-slate-800">${escapeHtml(p ? p.nama : 'Petani')}</div>
            ${t.catatan ? `<div class="text-[11px] text-slate-400">${escapeHtml(t.catatan)}</div>` : ''}
          </td>
          <td class="px-4 py-3 text-xs font-semibold">${escapeHtml(t.jenis_pupuk)}</td>
          <td class="px-4 py-3 text-right font-bold">${fmtKg(t.jumlah_tebus_kg)} kg</td>
          <td class="px-4 py-3">${sumberBadge}</td>
        </tr>
      `;
    }).join('') || `<tr><td colspan="5" class="px-5 py-8 text-center text-xs text-slate-400">Belum ada riwayat transaksi.</td></tr>`;
  }

  function updateTxPetaniInfo() {
    const id = el('tx-petani-id').value;
    const box = el('tx-petani-info');
    if (!id) { box.classList.add('hidden'); return; }
    const sum = buildPetaniSummary().find((x) => x.id === id);
    const p = petaniCache.find((x) => x.id === id);
    if (!p) return;
    el('info-nama').textContent = p.nama;
    el('info-nik').textContent = `NIK: ${p.nik}`;
    el('info-kelompok').textContent = p.kelompok_tani || '-';
    el('info-sisa-urea').textContent = `${fmtKg(sum?.u.sisa || 0)} kg`;
    el('info-sisa-npk').textContent = `${fmtKg(sum?.n.sisa || 0)} kg`;
    box.classList.remove('hidden');
  }

  // Autocomplete Search Petani
  const searchInput = el('tx-petani-search');
  const dropdown = el('tx-petani-dropdown');

  function renderAutocomplete(qRaw) {
    const q = (qRaw || '').trim().toLowerCase();
    const sumMap = {};
    buildPetaniSummary().forEach((s) => { sumMap[s.id] = s; });

    const hits = petaniCache
      .filter((p) => (p.nama || '').toLowerCase().includes(q) || (p.nik || '').includes(q))
      .slice(0, 15);

    dropdown.innerHTML = hits.map((p) => {
      const s = sumMap[p.id];
      return `
        <button type="button" data-select-petani="${escapeHtml(p.id)}" class="w-full text-left px-3.5 py-2.5 hover:bg-emerald-50 transition flex items-center justify-between gap-2">
          <div>
            <div class="text-sm font-semibold text-slate-800">${escapeHtml(p.nama)}</div>
            <div class="text-[11px] font-mono text-slate-500">${escapeHtml(p.nik)} &bull; ${escapeHtml(p.kelompok_tani || '-')}</div>
          </div>
          <div class="text-right text-[10px] leading-tight shrink-0">
            <div class="text-blue-700 font-semibold">U: ${fmtKg(s?.u.sisa || 0)}</div>
            <div class="text-emerald-700 font-semibold">N: ${fmtKg(s?.n.sisa || 0)}</div>
          </div>
        </button>
      `;
    }).join('') || `<div class="p-3 text-xs text-slate-500 text-center">Petani tidak ditemukan.</div>`;

    dropdown.querySelectorAll('[data-select-petani]').forEach((btn) => {
      btn.addEventListener('click', () => window.selectPetaniForTx(btn.dataset.selectPetani));
    });
    dropdown.classList.remove('hidden');
  }

  searchInput.addEventListener('focus', () => renderAutocomplete(searchInput.value));
  searchInput.addEventListener('input', debounce(() => renderAutocomplete(searchInput.value), 150));
  document.addEventListener('click', (e) => {
    if (!searchInput.contains(e.target) && !dropdown.contains(e.target)) dropdown.classList.add('hidden');
  });

  window.selectPetaniForTx = function (id) {
    const p = petaniCache.find((x) => x.id === id);
    if (!p) return;
    el('tx-petani-id').value = p.id;
    searchInput.value = `${p.nama} (${p.nik})`;
    el('tx-petani-clear').classList.remove('hidden');
    dropdown.classList.add('hidden');
    updateTxPetaniInfo();
    updateAutoCadanganPreview();
  };

  window.clearSelectedPetani = function () {
    el('tx-petani-id').value = '';
    searchInput.value = '';
    el('tx-petani-clear').classList.add('hidden');
    el('tx-petani-info').classList.add('hidden');
    searchInput.focus();
  };

  window.quickTebus = function (petaniId) {
    window.switchTab('transaksi');
    window.selectPetaniForTx(petaniId);
  };

  window.setTxAmount = (val) => { el('tx-jumlah').value = val; };
  window.setTxSisa = () => {
    const id = el('tx-petani-id').value;
    if (!id) return showToast('Pilih petani terlebih dahulu', 'warning');
    const sum = buildPetaniSummary().find((x) => x.id === id);
    const j = el('tx-jenis').value;
    const sisa = j === 'UREA' ? sum?.u.sisa : sum?.n.sisa;
    el('tx-jumlah').value = sisa || 0;
  };
  window.autoCalcCadangan = () => {
    const jml = parseFloat(el('tx-jumlah').value || 0);
    if (jml <= 0) return showToast('Isi jumlah penebusan dulu', 'warning');
    const sisa = jml % 50 === 0 ? 0 : (50 - (jml % 50));
    el('tx-alokasi').value = sisa;
    showToast(`Sisa karung terbuka: ${sisa} kg`, 'success');
  };

  // ==================== DATA PETANI TABLE ====================
  function renderPetaniTable(summaryList) {
    const groups = [...new Set(petaniCache.map((p) => p.kelompok_tani || 'TANPA KELOMPOK'))].sort();
    const sel = el('filter-petani-kelompok');
    const prev = sel.value;
    sel.innerHTML = `<option value="ALL">Semua Kelompok</option>` + groups.map((g) => `<option value="${escapeHtml(g)}">${escapeHtml(g)}</option>`).join('');
    if (groups.includes(prev)) sel.value = prev;

    const sumMap = {};
    summaryList.forEach((s) => { sumMap[s.id] = s; });

    const q = (el('search-petani').value || '').toLowerCase();
    const fKel = sel.value;

    const list = petaniCache.filter((p) => {
      const grp = p.kelompok_tani || 'TANPA KELOMPOK';
      if (fKel !== 'ALL' && grp !== fKel) return false;
      if (q && !((p.nama || '').toLowerCase().includes(q) || (p.nik || '').includes(q))) return false;
      return true;
    });

    el('petani-table-body').innerHTML = list.map((p, idx) => {
      const s = sumMap[p.id];
      let badge = '<span class="px-2 py-0.5 rounded-full text-xs font-semibold bg-slate-100 text-slate-500">Tanpa Kuota</span>';
      if (s) {
        if (s.status === 'BELUM') badge = '<span class="px-2 py-0.5 rounded-full text-xs font-semibold bg-red-100 text-red-700">Belum</span>';
        if (s.status === 'SEBAGIAN') badge = '<span class="px-2 py-0.5 rounded-full text-xs font-semibold bg-amber-100 text-amber-800">Sebagian</span>';
        if (s.status === 'LUNAS') badge = '<span class="px-2 py-0.5 rounded-full text-xs font-semibold bg-emerald-100 text-emerald-800">Lunas</span>';
      }
      return `
        <tr class="hover:bg-slate-50">
          <td class="px-4 py-3 text-xs text-slate-400">${idx + 1}</td>
          <td class="px-4 py-3 text-xs text-slate-600">${escapeHtml(p.kelompok_tani || 'TANPA KELOMPOK')}</td>
          <td class="px-4 py-3">
            <div class="font-semibold text-slate-800">${escapeHtml(p.nama)}</div>
            <div class="text-[11px] font-mono text-slate-500">${escapeHtml(p.nik)}</div>
          </td>
          <td class="px-4 py-3 text-right text-xs"><strong class="text-blue-700">${fmtKg(s?.u.sisa || 0)}</strong> / ${fmtKg(s?.u.kuota || 0)}</td>
          <td class="px-4 py-3 text-right text-xs"><strong class="text-emerald-700">${fmtKg(s?.n.sisa || 0)}</strong> / ${fmtKg(s?.n.kuota || 0)}</td>
          <td class="px-4 py-3 text-center">${badge}</td>
        </tr>
      `;
    }).join('') || `<tr><td colspan="6" class="px-5 py-8 text-center text-xs text-slate-400">Tidak ada petani yang cocok.</td></tr>`;
  }

  function renderMutasiTable() {
    el('stok-history-body').innerHTML = mutasiRows.map((m) => `
      <tr class="hover:bg-slate-50">
        <td class="px-4 py-3 text-xs text-slate-500 whitespace-nowrap">${escapeHtml(formatDateID(m.created_at))}</td>
        <td class="px-4 py-3 text-xs font-bold">${escapeHtml(m.jenis_pupuk)}</td>
        <td class="px-4 py-3 text-xs">${m.tipe === 'MASUK_GUDANG' ? '<span class="text-emerald-700 font-semibold">Stok Masuk</span>' : '<span class="text-amber-700 font-semibold">Buka ke Cadangan</span>'}</td>
        <td class="px-4 py-3 text-right font-bold">${fmtKg(m.jumlah_kg)} kg</td>
        <td class="px-4 py-3 text-xs text-slate-600">${escapeHtml(m.catatan || '-')}</td>
      </tr>
    `).join('') || `<tr><td colspan="5" class="px-5 py-8 text-center text-xs text-slate-400">Belum ada riwayat mutasi stok.</td></tr>`;
  }

  function renderSeasonSettings() {
    ['MT1', 'MT2', 'MT3'].forEach((k) => {
      const m = mtMap[k];
      if (!m) return;
      el(`${k.toLowerCase()}-start`).value = m.tgl_mulai;
      el(`${k.toLowerCase()}-end`).value = m.tgl_selesai;
    });
  }

  // ==================== OFFLINE QUEUE & REALTIME ====================
  function ambilAntrean() {
    try {
      const parsed = JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  function simpanAntrean(items) {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(items));
    updateQueueBadge();
  }
  function updateQueueBadge() {
    const q = ambilAntrean().length;
    const b = el('queueBadge');
    b.textContent = `${q} antrean`;
    b.classList.toggle('hidden', q === 0);
  }

  async function simpanPenebusanSupabase(payload) {
    const { data: trxId, error } = await sb.rpc('proses_penebusan', {
      p_idempotency_key: payload.idempotencyKey,
      p_petani_id: payload.petaniId,
      p_musim_tanam_id: payload.musimTanamId,
      p_jenis_pupuk: payload.jenisPupuk,
      p_jumlah_tebus_kg: Number(payload.jumlahTebusKg),
      p_dari_gudang_kg: Number(payload.dariGudangKg),
      p_dari_cadangan_kg: Number(payload.dariCadanganKg),
      p_alokasi_ke_cadangan_kg: Number(payload.alokasiKeCadanganKg || 0),
      p_catatan: payload.catatan || null
    });
    if (error) return { ok: false, error: error.message };
    return { ok: true, trxId };
  }

  async function sinkronkanAntrean() {
    if (isSyncingQueue || !navigator.onLine || !currentUser || currentProfile?.role !== 'admin') return;
    const queue = ambilAntrean();
    if (!queue.length) return;

    isSyncingQueue = true;
    const sisa = [];
    let berhasil = 0;
    const gagalBisnis = [];

    try {
      for (const item of queue) {
        const res = await simpanPenebusanSupabase(item);
        if (res.ok) {
          berhasil += 1;
        } else if (isNetworkError(res.error || '')) {
          sisa.push(item);
        } else {
          gagalBisnis.push(res.error || 'Ditolak server');
        }
      }
      simpanAntrean(sisa);
      if (berhasil > 0) {
        showToast(`${berhasil} antrean transaksi offline berhasil disinkronkan!`, 'success');
        await muatSemuaData();
      }
      if (gagalBisnis.length > 0) {
        showToast(`${gagalBisnis.length} transaksi antrean ditolak server: ${gagalBisnis[0]}`, 'error');
      }
    } finally {
      isSyncingQueue = false;
    }
  }

  function mulaiRealtimeSync(kiosId) {
    if (realtimeChannel) sb.removeChannel(realtimeChannel);
    realtimeChannel = sb
      .channel(`sipupuk-kios-${kiosId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'stok_pupuk', filter: `kios_id=eq.${kiosId}` }, async () => { await loadStok(); renderAll(); })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'kuota_mt', filter: `kios_id=eq.${kiosId}` }, async () => { await loadMonitoring(); renderAll(); })
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'transaksi_penebusan', filter: `kios_id=eq.${kiosId}` }, async () => { await muatSemuaData(); })
      .subscribe();
  }

  // ==================== EVENT LISTENERS ====================
  el('btnTogglePassword').addEventListener('click', () => {
    const pw = el('loginPassword');
    const isHidden = pw.type === 'password';
    pw.type = isHidden ? 'text' : 'password';
    el('iconEyeOpen').classList.toggle('hidden', isHidden);
    el('iconEyeClosed').classList.toggle('hidden', !isHidden);
    el('btnTogglePassword').setAttribute('aria-label', isHidden ? 'Sembunyikan password' : 'Lihat password');
  });

  el('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = el('btnLogin');
    el('loginError').classList.add('hidden');
    setButtonLoading(btn, true, 'Masuk...');
    try {
      const { data, error } = await sb.auth.signInWithPassword({
        email: el('loginEmail').value.trim(),
        password: el('loginPassword').value
      });
      if (error) {
        el('loginError').textContent = error.message;
        el('loginError').classList.remove('hidden');
        return;
      }
      await loadProfileAndInit(data.user);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  el('btnLogout').addEventListener('click', async () => {
    if (realtimeChannel) sb.removeChannel(realtimeChannel);
    await sb.auth.signOut();
    location.reload();
  });

  el('header-mt-select').addEventListener('change', async (e) => {
    activeMT = e.target.value;
    await loadMonitoring();
    renderAll();
    showToast(`Beralih ke ${activeMT.replace('MT', 'MT ')}`, 'success');
  });

  ['dash-filter-kelompok', 'dash-filter-status', 'dash-sort'].forEach((id) => {
    el(id).addEventListener('change', () => renderDashboard(buildPetaniSummary()));
  });
  el('warning-search').addEventListener('input', debounce(() => renderDashboard(buildPetaniSummary()), 180));

  el('filter-petani-kelompok').addEventListener('change', () => renderPetaniTable(buildPetaniSummary()));
  el('search-petani').addEventListener('input', debounce(() => renderPetaniTable(buildPetaniSummary()), 180));

  el('filter-tx-jenis').addEventListener('change', renderTransaksiPanel);
  el('tx-jenis').addEventListener('change', renderTransaksiPanel);
  el('tx-sumber').addEventListener('change', () => {
    const isCad = el('tx-sumber').value === 'cadangan';
    el('tx-alokasi-wrapper').classList.toggle('hidden', isCad);
    if (isCad) el('tx-alokasi').value = 0;
  });

  // ==================== AUTO CADANGAN (KUOTA < 50 KG / MELEBIHI KUOTA) ====================
  function hitungRincianPenebusan(jumlah, sisaKuota, sumberManual, stokCadanganSaatIni) {
    const qty = Number(jumlah || 0);
    const sisa = Math.max(0, Number(sisaKuota || 0));
    const cadAwal = Number(stokCadanganSaatIni || 0);

    // Jika manual pilih cadangan, seluruhnya dari cadangan
    if (sumberManual === 'cadangan') {
      return {
        dariGudangKg: 0,
        dariCadanganKg: qty,
        selisihLebihKuotaKg: Math.max(0, qty - sisa),
        estimasiCadanganAkhir: cadAwal - qty,
        autoTriggered: false
      };
    }

    // Mode otomatis: jika sisa kuota < 50 kg dan jumlah melebihi sisa kuota,
    // maka porsi kuota diambil dari gudang (atau sesuai sisa) dan selisihnya dari stok cadangan.
    let dariCadanganKg = 0;
    let autoTriggered = false;
    if (qty > sisa && (sisa < 50 || sisa === 0)) {
      dariCadanganKg = qty - sisa;
      autoTriggered = true;
    } else if (qty > sisa) {
      dariCadanganKg = qty - sisa;
      autoTriggered = true;
    }

    const dariGudangKg = Math.max(0, qty - dariCadanganKg);
    return {
      dariGudangKg,
      dariCadanganKg,
      selisihLebihKuotaKg: Math.max(0, qty - sisa),
      estimasiCadanganAkhir: cadAwal - dariCadanganKg,
      autoTriggered
    };
  }

  function ensureAutoCadanganPreviewBox() {
    if (el('tx-auto-cadangan-info')) return el('tx-auto-cadangan-info');
    const jumlahInput = el('tx-jumlah');
    if (!jumlahInput) return null;
    const container = jumlahInput.closest('div')?.parentElement || el('form-transaksi');
    if (!container) return null;

    const box = document.createElement('div');
    box.id = 'tx-auto-cadangan-info';
    box.className = 'hidden mt-3 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 space-y-1';
    container.appendChild(box);
    return box;
  }

  function updateAutoCadanganPreview() {
    const box = ensureAutoCadanganPreviewBox();
    if (!box) return;

    const petaniId = el('tx-petani-id')?.value;
    const jenis = el('tx-jenis')?.value;
    const qty = Number(el('tx-jumlah')?.value || 0);
    const sumber = el('tx-sumber')?.value || 'gudang';

    if (!petaniId || !jenis || !Number.isFinite(qty) || qty <= 0) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }

    const sum = buildPetaniSummary().find((x) => x.id === petaniId);
    const sisaKuota = jenis === 'UREA' ? (sum?.u.sisa || 0) : (sum?.n.sisa || 0);
    const s = stokRows.find((x) => x.jenis_pupuk === jenis) || { stok_cadangan_kg: 0 };
    const cadAwal = Number(s.stok_cadangan_kg || 0);

    const calc = hitungRincianPenebusan(qty, sisaKuota, sumber, cadAwal);
    if (!calc.autoTriggered && sumber !== 'cadangan') {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }

    const isMinus = calc.estimasiCadanganAkhir < 0;
    box.className = `mt-3 rounded-xl border p-3 text-xs space-y-1 ${
      isMinus
        ? 'border-red-300 bg-red-50 text-red-900'
        : 'border-amber-200 bg-amber-50 text-amber-900'
    }`;

    box.innerHTML = `
      <div class="font-bold">${calc.autoTriggered ? 'Otomatis Menggunakan Stok Cadangan' : 'Penebusan dari Stok Cadangan'}</div>
      <div>Sisa kuota <b>${escapeHtml(jenis)}</b>: <b>${fmtKg(sisaKuota)} kg</b> &bull; Jumlah tebus: <b>${fmtKg(qty)} kg</b></div>
      <div>Porsi Gudang: <b>${fmtKg(calc.dariGudangKg)} kg</b> &bull; Porsi Cadangan: <b>${fmtKg(calc.dariCadanganKg)} kg</b></div>
      <div>Saldo Cadangan setelah transaksi: <b class="${isMinus ? 'text-red-700' : ''}">${fmtKg(calc.estimasiCadanganAkhir)} kg</b>${isMinus ? ' (akan menjadi minus)' : ''}</div>
    `;
    box.classList.remove('hidden');
  }

  ['tx-jumlah', 'tx-jenis', 'tx-sumber'].forEach((id) => {
    const node = el(id);
    if (node) {
      node.addEventListener('input', updateAutoCadanganPreview);
      node.addEventListener('change', updateAutoCadanganPreview);
    }
  });

  // Submit Penebusan
  el('form-transaksi').addEventListener('submit', async (e) => {
    e.preventDefault();
    const petaniId = el('tx-petani-id').value;
    const mtObj = mtMap[activeMT];
    if (!petaniId) return showToast('Pilih petani terlebih dahulu!', 'error');
    if (!mtObj) return showToast(`Jadwal ${activeMT} belum diatur!`, 'error');

    const jenis = el('tx-jenis').value;
    const jumlah = Number(el('tx-jumlah').value);
    const sumber = el('tx-sumber').value;
    const alokasi = sumber === 'gudang' ? Number(el('tx-alokasi').value || 0) : 0;

    if (!Number.isFinite(jumlah) || jumlah <= 0) {
      return showToast('Jumlah penebusan harus lebih dari 0 kg!', 'error');
    }
    if (!Number.isFinite(alokasi) || alokasi < 0) {
      return showToast('Alokasi cadangan tidak valid!', 'error');
    }

    const sum = buildPetaniSummary().find((x) => x.id === petaniId);
    const sisaKuota = jenis === 'UREA' ? Number(sum?.u.sisa || 0) : Number(sum?.n.sisa || 0);
    const stokJenis = stokRows.find((x) => x.jenis_pupuk === jenis) || { stok_cadangan_kg: 0 };
    const cadAwal = Number(stokJenis.stok_cadangan_kg || 0);

    const calc = hitungRincianPenebusan(jumlah, sisaKuota, sumber, cadAwal);
    const catatanAsli = el('tx-catatan').value.trim();
    const catatanAuto = calc.autoTriggered
      ? `[Auto Cadangan: Gudang ${fmtKg(calc.dariGudangKg)} kg, Cadangan ${fmtKg(calc.dariCadanganKg)} kg]`
      : '';
    const catatanFinal = [catatanAsli, catatanAuto].filter(Boolean).join(' ');

    if (calc.estimasiCadanganAkhir < 0) {
      showToast(
        `Stok cadangan ${jenis} tidak mencukupi. Saldo cadangan akan menjadi ${fmtKg(calc.estimasiCadanganAkhir)} kg (minus).`,
        'warning'
      );
    }

    const payload = {
      idempotencyKey: buatIdempotencyKey(petaniId, mtObj.id, jenis),
      petaniId,
      musimTanamId: mtObj.id,
      jenisPupuk: jenis,
      jumlahTebusKg: jumlah,
      dariGudangKg: calc.dariGudangKg,
      dariCadanganKg: calc.dariCadanganKg,
      alokasiKeCadanganKg: calc.autoTriggered ? 0 : alokasi,
      catatan: catatanFinal
    };

    if (!navigator.onLine) {
      const q = ambilAntrean();
      q.push(payload);
      simpanAntrean(q);
      return showToast('Offline: transaksi disimpan ke antrean lokal.', 'warning');
    }

    const submitBtn = e.target.querySelector('button[type="submit"]');
    setButtonLoading(submitBtn, true, 'Menyimpan...');
    try {
      const res = await simpanPenebusanSupabase(payload);
      if (!res.ok) {
        if (isNetworkError(res.error || '')) {
          const q = ambilAntrean();
          q.push(payload);
          simpanAntrean(q);
          return showToast('Koneksi bermasalah: transaksi masuk antrean lokal.', 'warning');
        }
        return showToast('Gagal: ' + res.error, 'error');
      }

      el('tx-jumlah').value = '';
      el('tx-alokasi').value = 0;
      el('tx-catatan').value = '';
      updateAutoCadanganPreview();
      showToast('Transaksi penebusan berhasil disimpan!', 'success');
      await muatSemuaData();
    } finally {
      setButtonLoading(submitBtn, false);
    }
  });

  // Buka 1 Karung Manual ke Cadangan
  window.openKarungToCadangan = function () {
    const jenis = el('manual-transfer-jenis').value;
    const curr = stokRows.find((x) => x.jenis_pupuk === jenis);
    if (!curr || Number(curr.stok_gudang_kg) < 50) return showToast(`Stok gudang ${jenis} kurang dari 50 kg!`, 'error');

    showConfirm(`Buka 1 Karung ${jenis} (50 kg)?`, `50 kg ${jenis} dipindahkan dari Gudang ke Stok Cadangan.`, async () => {
      const { error: rpcErr } = await sb.rpc('buka_karung_cadangan', {
        p_jenis_pupuk: jenis,
        p_jumlah_kg: 50,
        p_catatan: 'Buka 1 karung manual ke cadangan'
      });

      if (rpcErr && !/could not find the function|does not exist/i.test(rpcErr.message)) {
        return showToast('Gagal memindahkan stok: ' + rpcErr.message, 'error');
      }

      if (rpcErr) {
        const { error: updErr } = await sb.from('stok_pupuk').update({
          stok_gudang_kg: Number(curr.stok_gudang_kg) - 50,
          stok_cadangan_kg: Number(curr.stok_cadangan_kg) + 50,
          updated_at: new Date().toISOString()
        }).eq('id', curr.id);
        if (updErr) return showToast('Gagal update stok: ' + updErr.message, 'error');

        const { error: insErr } = await sb.from('mutasi_stok').insert({
          kios_id: currentProfile.kios_id, jenis_pupuk: jenis, tipe: 'BUKA_KARUNG_KE_CADANGAN',
          jumlah_kg: 50, catatan: 'Buka 1 karung manual ke cadangan', created_by: currentUser.id
        });
        if (insErr) showToast('Stok berubah, tetapi gagal mencatat mutasi: ' + insErr.message, 'warning');
      }

      showToast(`1 karung ${jenis} (50 kg) masuk ke Cadangan!`, 'success');
      await muatSemuaData();
    });
  };

  // Stok Masuk Gudang
  el('stok-karung').addEventListener('input', (e) => {
    const k = parseInt(e.target.value || 0, 10);
    el('stok-preview-kg').textContent = `${k > 0 ? k * 50 : 0} kg`;
  });

  el('form-stok-masuk').addEventListener('submit', async (e) => {
    e.preventDefault();
    const jenis = el('stok-jenis').value;
    const karung = parseInt(el('stok-karung').value, 10);
    if (!Number.isInteger(karung) || karung <= 0) return showToast('Jumlah karung harus angka bulat > 0!', 'error');

    const kg = karung * 50;
    const ket = el('stok-ket').value.trim() || `Stok Masuk ${karung} karung`;
    const curr = stokRows.find((x) => x.jenis_pupuk === jenis);
    if (!curr) return showToast(`Data stok ${jenis} tidak ditemukan.`, 'error');

    const submitBtn = e.target.querySelector('button[type="submit"]');
    setButtonLoading(submitBtn, true, 'Menyimpan...');
    try {
      const { error: rpcErr } = await sb.rpc('tambah_stok_gudang', {
        p_jenis_pupuk: jenis,
        p_jumlah_kg: kg,
        p_catatan: ket
      });

      if (rpcErr && !/could not find the function|does not exist/i.test(rpcErr.message)) {
        return showToast('Gagal menambah stok: ' + rpcErr.message, 'error');
      }

      if (rpcErr) {
        const { error: updErr } = await sb.from('stok_pupuk').update({
          stok_gudang_kg: Number(curr.stok_gudang_kg) + kg,
          updated_at: new Date().toISOString()
        }).eq('id', curr.id);
        if (updErr) return showToast('Gagal update stok: ' + updErr.message, 'error');

        const { error: insErr } = await sb.from('mutasi_stok').insert({
          kios_id: currentProfile.kios_id, jenis_pupuk: jenis, tipe: 'MASUK_GUDANG',
          jumlah_kg: kg, catatan: ket, created_by: currentUser.id
        });
        if (insErr) showToast('Stok bertambah, tetapi gagal mencatat mutasi: ' + insErr.message, 'warning');
      }

      el('stok-karung').value = '';
      el('stok-preview-kg').textContent = '0 kg';
      el('stok-ket').value = '';
      showToast(`+${karung} karung ${jenis} (${kg} kg) ditambahkan.`, 'success');
      await muatSemuaData();
    } finally {
      setButtonLoading(submitBtn, false);
    }
  });

  // Simpan Jadwal Musim Tanam
  el('form-musim').addEventListener('submit', async (e) => {
    e.preventDefault();
    const rows = ['MT1', 'MT2', 'MT3'].map((k) => ({
      kios_id: currentProfile.kios_id,
      tahun: tahunAktif,
      kode_mt: k,
      tgl_mulai: el(`${k.toLowerCase()}-start`).value,
      tgl_selesai: el(`${k.toLowerCase()}-end`).value
    }));
    const invalid = rows.find((r) => r.tgl_selesai < r.tgl_mulai);
    if (invalid) return showToast(`Tanggal berakhir ${invalid.kode_mt} tidak boleh sebelum tanggal mulai!`, 'error');

    const submitBtn = e.target.querySelector('button[type="submit"]');
    setButtonLoading(submitBtn, true, 'Menyimpan...');
    try {
      const { error } = await sb.from('musim_tanam').upsert(rows, { onConflict: 'kios_id,tahun,kode_mt' });
      if (error) return showToast('Gagal menyimpan jadwal: ' + error.message, 'error');
      showToast('Jadwal musim tanam berhasil disimpan!', 'success');
      await loadMusimTanam();
      renderAll();
    } finally {
      setButtonLoading(submitBtn, false);
    }
  });

  // Export CSV Monitoring (CSV Formula Injection Safe)
  el('btnExportCsv').addEventListener('click', () => {
    const header = ['Kelompok Tani', 'NIK', 'Nama', 'MT', 'Pupuk', 'Kuota (kg)', 'Terpakai (kg)', 'Sisa (kg)', 'Belum Menebus'];
    const lines = [header.join(',')];
    monitoringRows.forEach((r) => {
      lines.push([
        sanitizeCsvCell(r.kelompok_tani || ''),
        sanitizeCsvCell(`'${r.nik || ''}`),
        sanitizeCsvCell(r.nama || ''),
        sanitizeCsvCell(r.kode_mt || ''),
        sanitizeCsvCell(r.jenis_pupuk || ''),
        Number(r.kuota_kg || 0),
        Number(r.terpakai_kg || 0),
        Number(r.sisa_kuota_kg || 0),
        r.belum_menebus ? 'YA' : 'TIDAK'
      ].join(','));
    });
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `monitoring-sipupuk-${activeMT}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  // ==================== IMPORT PDF e-RDKK (KELOMPOK + KUOTA MT1/MT2/MT3) ====================
  function extractKelompokTani(fullText, fallbackValue) {
    const m = fullText.match(/Kelompok\s*Tani\s*\|\s*:?\s*([0-9A-Za-z.\s-]+?)(?=\s*Subsektor|\s*Komoditas|\s*Kios|$)/i)
      || fullText.match(/Kelompok\s*Tani\s*[:|]?\s*([0-9A-Za-z.\s-]+?)(?=\s*Subsektor|\s*Komoditas|\s*Kios|$)/i);
    if (m && m[1]) {
      const cleaned = m[1].replace(/^[:|\s]+/, '').replace(/\s+/g, ' ').trim();
      if (cleaned) return cleaned;
    }
    return fallbackValue || 'TIDAK TERDETEKSI';
  }

  function groupPdfItemsIntoRows(items) {
    const lines = [];
    const sorted = [...items].sort((a, b) => {
      const dy = Math.abs(b.transform[5] - a.transform[5]);
      if (dy > 4) return b.transform[5] - a.transform[5];
      return a.transform[4] - b.transform[4];
    });
    for (const it of sorted) {
      const str = (it.str || '').trim();
      if (!str) continue;
      const y = it.transform[5];
      const x = it.transform[4];
      let line = lines.find((l) => Math.abs(l.y - y) <= 4);
      if (!line) {
        line = { y, items: [] };
        lines.push(line);
      }
      line.items.push({ x, str });
    }
    return lines.map((l) => {
      l.items.sort((a, b) => a.x - b.x);
      return l.items.map((it) => it.str).join(' ');
    });
  }

  function chunkArray(arr, size = 300) {
    const out = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  }

  el('pdf-import-input').addEventListener('change', async (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length || !window.pdfjsLib) return;
    const statusBox = el('pdf-import-status');
    statusBox.classList.remove('hidden');
    el('btnUploadPdfData').classList.add('hidden');
    parsedPdfRows = [];

    const summaryPerFile = [];
    const failedFiles = [];

    for (let fIdx = 0; fIdx < files.length; fIdx++) {
      const file = files[fIdx];
      el('pdf-preview-text').textContent = `Membaca file ${fIdx + 1}/${files.length}: "${file.name}"...`;

      try {
        const buf = await file.arrayBuffer();
        const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
        let lastKelompok = 'TIDAK TERDETEKSI';
        let fileCount = 0;

        for (let i = 1; i <= pdf.numPages; i++) {
          const page = await pdf.getPage(i);
          const tc = await page.getTextContent();
          const flatText = tc.items.map((it) => it.str).join(' ');
          lastKelompok = extractKelompokTani(flatText, lastKelompok);

          const rowLines = groupPdfItemsIntoRows(tc.items);
          for (const rowText of rowLines) {
            const m = rowText.match(/(\d{16})\s+([A-Z.'\s]+?)\s+(\d+[.,]\d{3})\s+(.+)$/);
            if (!m) continue;
            const nik = m[1];
            const nama = m[2].replace(/\s+/g, ' ').trim();
            const luas_tanam_ha = parseIdNumber(m[3]);
            const nums = (m[4].match(/\d{1,3}(?:\.\d{3})*|\d+/g) || []).map(parseIdNumber);

            const urea = { MT1: nums[0] || 0, MT2: nums[1] || 0, MT3: nums[2] || 0 };
            const npk = { MT1: nums[4] || 0, MT2: nums[5] || 0, MT3: nums[6] || 0 };

            parsedPdfRows.push({
              nik,
              nama,
              kelompok_tani: lastKelompok,
              luas_tanam_ha,
              kuota: { UREA: urea, NPK: npk }
            });
            fileCount += 1;
          }
        }
        summaryPerFile.push(`&bull; ${escapeHtml(file.name)}: <b>${fileCount} petani</b> (${escapeHtml(lastKelompok)})`);
      } catch (err) {
        failedFiles.push(`${escapeHtml(file.name)} (${escapeHtml(err?.message || 'File tidak valid')})`);
      }
    }

    const unikMap = new Map();
    parsedPdfRows.forEach((r) => unikMap.set(r.nik, r));
    parsedPdfRows = Array.from(unikMap.values());

    let previewHtml = `<b>Total terbaca: ${parsedPdfRows.length} petani unik dari ${files.length} PDF.</b><br>`;
    if (summaryPerFile.length) {
      previewHtml += summaryPerFile.slice(0, 10).join('<br>');
      if (summaryPerFile.length > 10) previewHtml += `<br>...dan ${summaryPerFile.length - 10} file lainnya.`;
    }
    if (parsedPdfRows.length) {
      previewHtml += `<br><br><b>Contoh data:</b><br>` + parsedPdfRows.slice(0, 5).map((r) =>
        `${escapeHtml(r.nik)} — ${escapeHtml(r.nama)} (${escapeHtml(r.kelompok_tani)}) | MT1: U=${r.kuota.UREA.MT1}, N=${r.kuota.NPK.MT1}`
      ).join('<br>');
    }
    if (failedFiles.length) {
      previewHtml += `<br><br><span class="text-red-700 font-semibold">Gagal dibaca (${failedFiles.length}):</span><br>${failedFiles.join('<br>')}`;
    }

    el('pdf-preview-text').innerHTML = previewHtml;
    el('btnUploadPdfData').classList.toggle('hidden', parsedPdfRows.length === 0);
  });

  el('btnUploadPdfData').addEventListener('click', async () => {
    if (!parsedPdfRows.length) return;
    if (!mtMap.MT1 || !mtMap.MT2 || !mtMap.MT3) {
      return showToast('Atur jadwal MT 1, MT 2, dan MT 3 dulu di tab Jadwal Musim Tanam agar kuota bisa disimpan!', 'warning');
    }

    const btn = el('btnUploadPdfData');
    setButtonLoading(btn, true, 'Menyimpan petani & kuota...');
    try {
      // 1. Upsert data petani per batch (chunk 300)
      const petaniPayload = parsedPdfRows.map((r) => ({
        kios_id: currentProfile.kios_id,
        nik: r.nik,
        nama: r.nama,
        kelompok_tani: r.kelompok_tani,
        luas_tanam_ha: r.luas_tanam_ha
      }));
      for (const batch of chunkArray(petaniPayload, 300)) {
        const { error: petaniErr } = await sb
          .from('petani')
          .upsert(batch, { onConflict: 'kios_id,nik' });
        if (petaniErr) return showToast('Gagal upload petani: ' + petaniErr.message, 'error');
      }

      // 2. Ambil id petani hasil upsert per batch (chunk 300)
      const nikToId = {};
      const allNiks = parsedPdfRows.map((r) => r.nik);
      for (const nikBatch of chunkArray(allNiks, 300)) {
        const { data: petaniDb, error: fetchErr } = await sb
          .from('petani')
          .select('id, nik')
          .eq('kios_id', currentProfile.kios_id)
          .in('nik', nikBatch);
        if (fetchErr) return showToast('Gagal mengambil ID petani: ' + fetchErr.message, 'error');
        (petaniDb || []).forEach((p) => { nikToId[p.nik] = p.id; });
      }

      // 3. Susun & upsert kuota_mt per batch (chunk 400)
      const kuotaPayload = [];
      for (const r of parsedPdfRows) {
        const petaniId = nikToId[r.nik];
        if (!petaniId) continue;
        for (const mtKode of ['MT1', 'MT2', 'MT3']) {
          const mtObj = mtMap[mtKode];
          if (!mtObj) continue;
          for (const jenis of FERTILIZERS) {
            kuotaPayload.push({
              kios_id: currentProfile.kios_id,
              petani_id: petaniId,
              musim_tanam_id: mtObj.id,
              jenis_pupuk: jenis,
              kuota_kg: Number(r.kuota?.[jenis]?.[mtKode] || 0)
            });
          }
        }
      }

      const kuotaBatches = chunkArray(kuotaPayload, 400);
      for (let b = 0; b < kuotaBatches.length; b++) {
        btn.innerHTML = escapeHtml(`Menyimpan kuota ${b + 1}/${kuotaBatches.length}...`);
        const { error: kuotaErr } = await sb
          .from('kuota_mt')
          .upsert(kuotaBatches[b], { onConflict: 'petani_id,musim_tanam_id,jenis_pupuk' });
        if (kuotaErr) {
          return showToast('Petani tersimpan, tetapi gagal simpan kuota_mt: ' + kuotaErr.message, 'error');
        }
      }

      showToast(`${parsedPdfRows.length} petani & ${kuotaPayload.length} baris kuota MT1-MT3 berhasil disimpan!`, 'success');
      el('btnUploadPdfData').classList.add('hidden');
      el('pdf-import-input').value = '';
      await muatSemuaData();
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // ==================== RESET SEMUA DATA PETANI ====================
  function ensureResetPetaniButton() {
    if (el('btnResetPetani')) return;
    const uploadBtn = el('btnUploadPdfData');
    if (!uploadBtn || !uploadBtn.parentElement) return;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'btnResetPetani';
    btn.dataset.role = 'admin-only';
    btn.className =
      'px-3.5 py-2 rounded-xl border border-red-300 bg-red-50 hover:bg-red-100 text-red-700 text-xs font-semibold transition';
    btn.textContent = 'Reset Semua Data Petani';
    uploadBtn.parentElement.appendChild(btn);

    if (currentProfile?.role !== 'admin') {
      btn.style.display = 'none';
    }

    btn.addEventListener('click', handleResetPetaniClick);
  }

  async function handleResetPetaniClick() {
    if (!currentProfile || currentProfile.role !== 'admin') {
      return showToast('Hanya admin yang dapat mereset data petani.', 'error');
    }

    const kiosId = currentProfile.kios_id;
    const msg =
      'PERINGATAN: Ini akan menghapus SEMUA data petani, kuota MT, dan riwayat transaksi penebusan pada kios ini agar data petani benar-benar kosong sebelum import ulang. Tindakan ini tidak bisa dibatalkan. Lanjutkan?';

    showConfirm('Konfirmasi Reset Semua Data Petani', msg, async () => {
      const btn = el('btnResetPetani');
      setButtonLoading(btn, true, 'Mereset...');
      try {
        // 1. Coba RPC atomik bila tersedia di Supabase
        const { error: rpcErr } = await sb.rpc('reset_semua_data_petani_kios', {
          p_kios_id: kiosId
        });

        if (rpcErr) {
          if (!/could not find the function|does not exist/i.test(rpcErr.message)) {
            return showToast('Gagal reset semua data petani: ' + rpcErr.message, 'error');
          }

          // 2. Fallback berurutan: transaksi_penebusan -> kuota_mt -> petani
          const { error: delTxErr } = await sb
            .from('transaksi_penebusan')
            .delete()
            .eq('kios_id', kiosId);
          if (delTxErr) {
            return showToast('Gagal menghapus transaksi penebusan: ' + delTxErr.message, 'error');
          }

          const { error: delKuotaErr } = await sb
            .from('kuota_mt')
            .delete()
            .eq('kios_id', kiosId);
          if (delKuotaErr) {
            return showToast('Gagal menghapus kuota MT: ' + delKuotaErr.message, 'error');
          }

          const { error: delPetaniErr } = await sb
            .from('petani')
            .delete()
            .eq('kios_id', kiosId);
          if (delPetaniErr) {
            return showToast('Gagal menghapus data petani: ' + delPetaniErr.message, 'error');
          }
        }

        parsedPdfRows = [];
        petaniCache = [];
        monitoringRows = [];
        transaksiRows = [];
        if (el('pdf-import-input')) el('pdf-import-input').value = '';
        if (el('btnUploadPdfData')) el('btnUploadPdfData').classList.add('hidden');
        if (el('pdf-preview-text')) {
          el('pdf-preview-text').textContent =
            'Semua data petani, kuota MT, dan riwayat transaksi telah direset. Silakan import PDF e-RDKK baru.';
        }

        await muatSemuaData();
        showToast('Semua data petani berhasil direset!', 'success');
      } finally {
        setButtonLoading(btn, false);
      }
    });
  }


  // ==================== RESET STOK PUPUK KE 0 ====================
  function initResetStokButton() {
    const btn = el('btnResetStok');
    if (!btn || btn.dataset.bound === '1') return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', handleResetStokClick);
  }

  async function handleResetStokClick() {
    if (!currentProfile || currentProfile.role !== 'admin') {
      return showToast('Hanya admin yang dapat mereset stok pupuk.', 'error');
    }

    const kiosId = currentProfile.kios_id;
    const msg =
      'PERINGATAN: Seluruh Stok Gudang dan Stok Cadangan (UREA & NPK) pada kios ini akan diubah menjadi 0 kg. Riwayat transaksi penebusan dan data petani tidak akan terhapus. Lanjutkan?';

    showConfirm('Konfirmasi Reset Stok Pupuk', msg, async () => {
      const btn = el('btnResetStok');
      setButtonLoading(btn, true, 'Mereset stok...');
      try {
        // 1. Coba RPC atomik bila tersedia di Supabase
        const { error: rpcErr } = await sb.rpc('reset_stok_pupuk_kios', {
          p_kios_id: kiosId
        });

        if (rpcErr) {
          if (!/could not find the function|does not exist/i.test(rpcErr.message)) {
            return showToast('Gagal reset stok pupuk: ' + rpcErr.message, 'error');
          }

          // 2. Fallback langsung update stok_pupuk -> 0
          const { error: updErr } = await sb
            .from('stok_pupuk')
            .update({
              stok_gudang_kg: 0,
              stok_cadangan_kg: 0,
              updated_at: new Date().toISOString()
            })
            .eq('kios_id', kiosId);

          if (updErr) {
            return showToast('Gagal mereset stok pupuk: ' + updErr.message, 'error');
          }

          // Catat ke mutasi_stok bila diizinkan RLS
          const logRows = FERTILIZERS.map((jenis) => ({
            kios_id: kiosId,
            jenis_pupuk: jenis,
            tipe: 'BUKA_KARUNG_KE_CADANGAN',
            jumlah_kg: 0,
            catatan: 'Reset stok pupuk ke 0 kg (manual oleh admin)',
            created_by: currentUser?.id || null
          }));
          const { error: mutErr } = await sb.from('mutasi_stok').insert(logRows);
          if (mutErr) {
            showToast('Stok berhasil direset ke 0, namun gagal mencatat log mutasi: ' + mutErr.message, 'warning');
          }
        }

        await muatSemuaData();
        showToast('Seluruh stok pupuk berhasil direset menjadi 0 kg!', 'success');
      } finally {
        setButtonLoading(btn, false);
      }
    });
  }

  const origRenderAll = renderAll;
  renderAll = function patchedRenderAll() {
    origRenderAll();
    ensureResetPetaniButton();
    initResetStokButton();
  };

  // Online / Offline indicator
  window.addEventListener('online', () => {
    el('onlineBadge').textContent = 'Online';
    el('onlineBadge').className = 'text-xs font-semibold bg-emerald-500 px-2.5 py-1.5 rounded-xl';
    sinkronkanAntrean();
  });
  window.addEventListener('offline', () => {
    el('onlineBadge').textContent = 'Offline';
    el('onlineBadge').className = 'text-xs font-semibold bg-amber-500 px-2.5 py-1.5 rounded-xl';
  });

  // Auto-restore session
  sb.auth.getSession().then(({ data }) => {
    if (data?.session?.user) loadProfileAndInit(data.session.user);
  });
})();
