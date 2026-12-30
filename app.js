(() => {
  const cfg = window.SIPUPUK_CONFIG || {};
  const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true }
  });

  if (window.pdfjsLib) {
    pdfjsLib.GlobalWorkerOptions.workerSrc =
      'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  }

  const FERTILIZERS = ['UREA', 'NPK', 'ORGANIK'];
  const QUEUE_KEY = 'sipupuk_pending_queue_v1';

  let currentUser = null;
  let currentProfile = null;
  let realtimeChannel = null;
  let activeMT = 'MT1';
  let tahunAktif = Number(cfg.TAHUN_AKTIF || 2026);

  let mtMap = {};         // { MT1: { id, tgl_mulai, tgl_selesai, ... } }
  let stokRows = [];      // dari tabel stok_pupuk
  let monitoringRows = []; // dari view v_monitoring_pengawas
  let petaniCache = [];   // dari tabel petani
  let transaksiRows = []; // dari transaksi_penebusan
  let mutasiRows = [];    // dari mutasi_stok
  let parsedPdfRows = [];

  const el = (id) => document.getElementById(id);

  function fmtKg(n) {
    return Number(n || 0).toLocaleString('id-ID', { maximumFractionDigits: 2 });
  }

  function formatDateID(dateStr) {
    if (!dateStr) return '-';
    const d = new Date(dateStr.includes('T') ? dateStr : dateStr + 'T00:00:00');
    return d.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  function showToast(message, type = 'success') {
    const container = el('toast-container');
    const colors = {
      success: 'bg-emerald-700 text-white border-emerald-600',
      error: 'bg-red-600 text-white border-red-500',
      warning: 'bg-amber-500 text-white border-amber-400'
    };
    const toast = document.createElement('div');
    toast.className = `pointer-events-auto px-4 py-3 rounded-xl shadow-lg border text-sm font-medium transition-all duration-300 transform translate-y-2 opacity-0 ${colors[type] || colors.success}`;
    toast.textContent = message;
    container.appendChild(toast);
    requestAnimationFrame(() => toast.classList.remove('translate-y-2', 'opacity-0'));
    setTimeout(() => {
      toast.classList.add('opacity-0', 'translate-y-2');
      setTimeout(() => toast.remove(), 300);
    }, 3200);
  }

  let confirmCallback = null;
  function showConfirm(title, message, onOk) {
    el('confirm-title').textContent = title;
    el('confirm-message').textContent = message;
    el('confirm-modal').classList.remove('hidden');
    el('confirm-modal').classList.add('flex');
    confirmCallback = onOk;
  }
  el('confirm-cancel').addEventListener('click', () => {
    el('confirm-modal').classList.add('hidden');
    el('confirm-modal').classList.remove('flex');
    confirmCallback = null;
  });
  el('confirm-ok').addEventListener('click', () => {
    el('confirm-modal').classList.add('hidden');
    el('confirm-modal').classList.remove('flex');
    if (confirmCallback) confirmCallback();
    confirmCallback = null;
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

    if (error) {
      el('loginError').textContent = 'Profil user belum ada di public.profiles: ' + error.message;
      el('loginError').classList.remove('hidden');
      await sb.auth.signOut();
      return;
    }

    currentProfile = profile;
    el('authScreen').classList.add('hidden');
    el('appScreen').classList.remove('hidden');
    el('headerSubtitle').textContent = `${profile.nama_lengkap} • KDKMP Padalarang`;
    terapkanHakAksesUI(profile.role);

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
    const { data } = await sb
      .from('musim_tanam')
      .select('*')
      .eq('kios_id', currentProfile.kios_id)
      .eq('tahun', tahunAktif);
    mtMap = {};
    (data || []).forEach((m) => { mtMap[m.kode_mt] = m; });
  }

  async function loadStok() {
    const { data } = await sb
      .from('stok_pupuk')
      .select('*')
      .eq('kios_id', currentProfile.kios_id)
      .order('jenis_pupuk');
    stokRows = data || [];
  }

  async function loadMonitoring() {
    const { data } = await sb
      .from('v_monitoring_pengawas')
      .select('*')
      .eq('tahun', tahunAktif)
      .eq('kode_mt', activeMT);
    monitoringRows = data || [];
  }

  async function loadPetaniCache() {
    const { data } = await sb
      .from('petani')
      .select('id, nik, nama, kelompok_tani, luas_tanam_ha')
      .eq('kios_id', currentProfile.kios_id)
      .order('nama');
    petaniCache = data || [];
  }

  async function loadTransaksi() {
    const { data } = await sb
      .from('transaksi_penebusan')
      .select('id, created_at, petani_id, jenis_pupuk, jumlah_tebus_kg, dari_gudang_kg, dari_cadangan_kg, alokasi_ke_cadangan_kg, catatan, musim_tanam_id')
      .eq('kios_id', currentProfile.kios_id)
      .order('created_at', { ascending: false })
      .limit(100);
    transaksiRows = data || [];
  }

  async function loadMutasi() {
    const { data } = await sb
      .from('mutasi_stok')
      .select('*')
      .eq('kios_id', currentProfile.kios_id)
      .order('created_at', { ascending: false })
      .limit(100);
    mutasiRows = data || [];
  }

  // Agregasi monitoringRows menjadi per petani (Urea, NPK, Organik)
  function buildPetaniSummary() {
    const map = {};
    monitoringRows.forEach((r) => {
      if (!map[r.petani_id]) {
        map[r.petani_id] = {
          id: r.petani_id,
          nik: r.nik,
          nama: r.nama,
          kelompok: r.kelompok_tani || 'TANPA KELOMPOK',
          u: { kuota: 0, terpakai: 0, sisa: 0 },
          n: { kuota: 0, terpakai: 0, sisa: 0 },
          o: { kuota: 0, terpakai: 0, sisa: 0 }
        };
      }
      const p = map[r.petani_id];
      const target = r.jenis_pupuk === 'UREA' ? p.u : (r.jenis_pupuk === 'NPK' ? p.n : p.o);
      target.kuota += Number(r.kuota_kg || 0);
      target.terpakai += Number(r.terpakai_kg || 0);
      target.sisa += Number(r.sisa_kuota_kg || 0);
    });

    return Object.values(map).map((p) => {
      const totalKuota = p.u.kuota + p.n.kuota + p.o.kuota;
      const totalTerpakai = p.u.terpakai + p.n.terpakai + p.o.terpakai;
      const totalSisa = p.u.sisa + p.n.sisa + p.o.sisa;
      let status = 'BELUM';
      if (totalKuota > 0 && totalSisa === 0) status = 'LUNAS';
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
    // 1. Cards per Pupuk
    const colorMap = {
      UREA: { border: 'border-blue-200', badge: 'bg-blue-100 text-blue-700', text: 'text-blue-700' },
      NPK: { border: 'border-emerald-200', badge: 'bg-emerald-100 text-emerald-700', text: 'text-emerald-700' },
      ORGANIK: { border: 'border-amber-200', badge: 'bg-amber-100 text-amber-700', text: 'text-amber-700' }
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
            <span class="px-2.5 py-1 rounded-lg text-xs font-bold ${c.badge}">${jenis}</span>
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

    // 2. Overall Stats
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

    // 3. Season Banner
    const mtObj = mtMap[activeMT];
    const banner = el('season-banner');
    const navBadge = el('nav-alert-badge');
    if (mtObj) {
      const daysLeft = Math.ceil((new Date(mtObj.tgl_selesai + 'T00:00:00') - new Date()) / 86400000);
      if (daysLeft <= 60 && daysLeft >= 0 && belumLunas.length > 0) {
        navBadge.textContent = belumLunas.length;
        navBadge.classList.remove('hidden');
        banner.className = 'rounded-2xl p-4 sm:p-5 border border-amber-300 bg-amber-50 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm';
        banner.innerHTML = `
          <div>
            <div class="font-bold text-amber-900 text-sm sm:text-base">PERINGATAN 2 BULAN TERAKHIR: Sisa ${daysLeft} hari menuju akhir ${activeMT}!</div>
            <p class="text-xs text-amber-800 mt-1">Periode: ${formatDateID(mtObj.tgl_mulai)} s/d ${formatDateID(mtObj.tgl_selesai)}. Terdapat <strong>${belumLunas.length} petani</strong> yang belum menebus lunas.</p>
          </div>
          ${currentProfile.role === 'admin' ? `<button onclick="window.switchTab('pengaturan')" class="px-3.5 py-2 bg-white border border-amber-300 text-amber-800 rounded-xl text-xs font-semibold hover:bg-amber-100 transition whitespace-nowrap">Atur Jadwal MT</button>` : ''}
        `;
      } else if (daysLeft < 0) {
        navBadge.classList.add('hidden');
        banner.className = 'rounded-2xl p-4 sm:p-5 border border-red-200 bg-red-50 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm';
        banner.innerHTML = `
          <div>
            <div class="font-bold text-red-800 text-sm sm:text-base">${activeMT} Telah Berakhir (${Math.abs(daysLeft)} hari yang lalu)</div>
            <p class="text-xs text-red-700 mt-1">Periode: ${formatDateID(mtObj.tgl_mulai)} s/d ${formatDateID(mtObj.tgl_selesai)}. Terdapat <strong>${belumLunas.length} petani</strong> belum lunas.</p>
          </div>
        `;
      } else {
        navBadge.classList.add('hidden');
        banner.className = 'rounded-2xl p-4 sm:p-5 border border-emerald-200 bg-emerald-50 flex flex-col sm:flex-row sm:items-center justify-between gap-4 shadow-sm';
        banner.innerHTML = `
          <div>
            <div class="font-bold text-emerald-900 text-sm sm:text-base">${activeMT} Sedang Berjalan (Sisa ${daysLeft} hari lagi)</div>
            <p class="text-xs text-emerald-700 mt-1">Periode: ${formatDateID(mtObj.tgl_mulai)} s/d ${formatDateID(mtObj.tgl_selesai)}. Peringatan otomatis aktif jika sisa waktu &le; 60 hari.</p>
          </div>
        `;
      }
    } else {
      banner.className = 'rounded-2xl p-4 border border-slate-200 bg-white text-xs text-slate-600';
      banner.textContent = `Jadwal ${activeMT} tahun ${tahunAktif} belum diatur.`;
    }

    // 4. Dropdown Kelompok Tani
    const groups = [...new Set(summaryList.map((p) => p.kelompok))].sort();
    const selDash = el('dash-filter-kelompok');
    const prevVal = selDash.value;
    selDash.innerHTML = `<option value="ALL">Semua Kelompok</option>` + groups.map((g) => `<option value="${g}">${g}</option>`).join('');
    if (groups.includes(prevVal)) selDash.value = prevVal;

    // 5. Rekap per Kelompok Tani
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
          <td class="px-5 py-3 font-semibold text-slate-800">${g.kelompok}</td>
          <td class="px-4 py-3 text-right">${g.count}</td>
          <td class="px-4 py-3 text-right">${fmtKg(g.kuota)}</td>
          <td class="px-4 py-3 text-right">${fmtKg(g.terpakai)}</td>
          <td class="px-4 py-3 text-right font-bold text-slate-800">${fmtKg(g.sisa)}</td>
          <td class="px-4 py-3 text-right ${g.belumLunas > 0 ? 'text-amber-700 font-bold' : 'text-emerald-700'}">${g.belumLunas}</td>
        </tr>
      `).join('') || `<tr><td colspan="6" class="px-5 py-6 text-center text-xs text-slate-400">Belum ada data kuota di ${activeMT}.</td></tr>`;

    // 6. Tabel Monitoring Detail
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
          <td class="px-4 py-3 text-xs text-slate-600">${p.kelompok}</td>
          <td class="px-4 py-3">
            <div class="font-semibold text-slate-800">${p.nama}</div>
            <div class="text-[11px] font-mono text-slate-400">${p.nik}</div>
          </td>
          <td class="px-3 py-3 text-right font-medium text-blue-700">${fmtKg(p.u.sisa)} kg</td>
          <td class="px-3 py-3 text-right font-medium text-emerald-700">${fmtKg(p.n.sisa)} kg</td>
          <td class="px-3 py-3 text-right font-medium text-amber-700">${fmtKg(p.o.sisa)} kg</td>
          <td class="px-3 py-3 text-center">${badge}</td>
          ${isAdmin ? `<td class="px-4 py-3 text-right"><button onclick="window.quickTebus('${p.id}')" class="px-3 py-1.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 rounded-lg text-xs font-semibold transition">Tebus</button></td>` : ''}
        </tr>
      `;
    }).join('') || `<tr><td colspan="${isAdmin ? 7 : 6}" class="px-5 py-8 text-center text-xs text-slate-400">Tidak ada petani yang cocok.</td></tr>`;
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
          <td class="px-4 py-3 text-xs text-slate-500 whitespace-nowrap">${formatDateID(t.created_at)}</td>
          <td class="px-4 py-3">
            <div class="font-medium text-slate-800">${p ? p.nama : 'Petani'}</div>
            ${t.catatan ? `<div class="text-[11px] text-slate-400">${t.catatan}</div>` : ''}
          </td>
          <td class="px-4 py-3 text-xs font-semibold">${t.jenis_pupuk}</td>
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
    el('info-sisa-organik').textContent = `${fmtKg(sum?.o.sisa || 0)} kg`;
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
      .filter((p) => p.nama.toLowerCase().includes(q) || p.nik.includes(q))
      .slice(0, 15);

    dropdown.innerHTML = hits.map((p) => {
      const s = sumMap[p.id];
      return `
        <button type="button" onclick="window.selectPetaniForTx('${p.id}')" class="w-full text-left px-3.5 py-2.5 hover:bg-emerald-50 transition flex items-center justify-between gap-2">
          <div>
            <div class="text-sm font-semibold text-slate-800">${p.nama}</div>
            <div class="text-[11px] font-mono text-slate-500">${p.nik} &bull; ${p.kelompok_tani || '-'}</div>
          </div>
          <div class="text-right text-[10px] leading-tight shrink-0">
            <div class="text-blue-700 font-semibold">U: ${fmtKg(s?.u.sisa || 0)}</div>
            <div class="text-emerald-700 font-semibold">N: ${fmtKg(s?.n.sisa || 0)}</div>
            <div class="text-amber-700 font-semibold">O: ${fmtKg(s?.o.sisa || 0)}</div>
          </div>
        </button>
      `;
    }).join('') || `<div class="p-3 text-xs text-slate-500 text-center">Petani tidak ditemukan.</div>`;
    dropdown.classList.remove('hidden');
  }

  searchInput.addEventListener('focus', () => renderAutocomplete(searchInput.value));
  searchInput.addEventListener('input', () => renderAutocomplete(searchInput.value));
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
    const sisa = j === 'UREA' ? sum?.u.sisa : (j === 'NPK' ? sum?.n.sisa : sum?.o.sisa);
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
    sel.innerHTML = `<option value="ALL">Semua Kelompok</option>` + groups.map((g) => `<option value="${g}">${g}</option>`).join('');
    if (groups.includes(prev)) sel.value = prev;

    const sumMap = {};
    summaryList.forEach((s) => { sumMap[s.id] = s; });

    const q = (el('search-petani').value || '').toLowerCase();
    const fKel = sel.value;

    const list = petaniCache.filter((p) => {
      const grp = p.kelompok_tani || 'TANPA KELOMPOK';
      if (fKel !== 'ALL' && grp !== fKel) return false;
      if (q && !(p.nama.toLowerCase().includes(q) || p.nik.includes(q))) return false;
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
          <td class="px-4 py-3 text-xs text-slate-600">${p.kelompok_tani || 'TANPA KELOMPOK'}</td>
          <td class="px-4 py-3">
            <div class="font-semibold text-slate-800">${p.nama}</div>
            <div class="text-[11px] font-mono text-slate-500">${p.nik}</div>
          </td>
          <td class="px-4 py-3 text-right text-xs"><strong class="text-blue-700">${fmtKg(s?.u.sisa || 0)}</strong> / ${fmtKg(s?.u.kuota || 0)}</td>
          <td class="px-4 py-3 text-right text-xs"><strong class="text-emerald-700">${fmtKg(s?.n.sisa || 0)}</strong> / ${fmtKg(s?.n.kuota || 0)}</td>
          <td class="px-4 py-3 text-right text-xs"><strong class="text-amber-700">${fmtKg(s?.o.sisa || 0)}</strong> / ${fmtKg(s?.o.kuota || 0)}</td>
          <td class="px-4 py-3 text-center">${badge}</td>
        </tr>
      `;
    }).join('') || `<tr><td colspan="7" class="px-5 py-8 text-center text-xs text-slate-400">Tidak ada petani yang cocok.</td></tr>`;
  }

  function renderMutasiTable() {
    el('stok-history-body').innerHTML = mutasiRows.map((m) => `
      <tr class="hover:bg-slate-50">
        <td class="px-4 py-3 text-xs text-slate-500 whitespace-nowrap">${formatDateID(m.created_at)}</td>
        <td class="px-4 py-3 text-xs font-bold">${m.jenis_pupuk}</td>
        <td class="px-4 py-3 text-xs">${m.tipe === 'MASUK_GUDANG' ? '<span class="text-emerald-700 font-semibold">Stok Masuk</span>' : '<span class="text-amber-700 font-semibold">Buka ke Cadangan</span>'}</td>
        <td class="px-4 py-3 text-right font-bold">${fmtKg(m.jumlah_kg)} kg</td>
        <td class="px-4 py-3 text-xs text-slate-600">${m.catatan || '-'}</td>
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
  function ambilAntrean() { return JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]'); }
  function simpanAntrean(items) { localStorage.setItem(QUEUE_KEY, JSON.stringify(items)); updateQueueBadge(); }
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
    if (!navigator.onLine || !currentUser || currentProfile?.role !== 'admin') return;
    const queue = ambilAntrean();
    if (!queue.length) return;
    const sisa = [];
    for (const item of queue) {
      const res = await simpanPenebusanSupabase(item);
      if (!res.ok && /fetch|network|failed/i.test(res.error || '')) sisa.push(item);
    }
    simpanAntrean(sisa);
    if (sisa.length < queue.length) {
      showToast('Antrean transaksi offline berhasil disinkronkan!', 'success');
      await muatSemuaData();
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
  // Toggle Password
  el('btnTogglePassword').addEventListener('click', () => {
    const pw = el('loginPassword');
    const isHidden = pw.type === 'password';
    pw.type = isHidden ? 'text' : 'password';
    el('iconEyeOpen').classList.toggle('hidden', isHidden);
    el('iconEyeClosed').classList.toggle('hidden', !isHidden);
    el('btnTogglePassword').setAttribute('aria-label', isHidden ? 'Sembunyikan password' : 'Lihat password');
  });

  // Login
  el('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    el('loginError').classList.add('hidden');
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
  });

  // Logout
  el('btnLogout').addEventListener('click', async () => {
    if (realtimeChannel) sb.removeChannel(realtimeChannel);
    await sb.auth.signOut();
    location.reload();
  });

  // Ganti Musim Tanam
  el('header-mt-select').addEventListener('change', async (e) => {
    activeMT = e.target.value;
    await loadMonitoring();
    renderAll();
    showToast(`Beralih ke ${activeMT.replace('MT', 'MT ')}`, 'success');
  });

  // Filter & Search Dashboard
  ['dash-filter-kelompok', 'dash-filter-status', 'dash-sort', 'warning-search'].forEach((id) => {
    el(id).addEventListener(id === 'warning-search' ? 'input' : 'change', () => renderDashboard(buildPetaniSummary()));
  });

  // Filter Petani
  ['search-petani', 'filter-petani-kelompok'].forEach((id) => {
    el(id).addEventListener(id === 'search-petani' ? 'input' : 'change', () => renderPetaniTable(buildPetaniSummary()));
  });

  // Filter Transaksi
  el('filter-tx-jenis').addEventListener('change', renderTransaksiPanel);
  el('tx-jenis').addEventListener('change', renderTransaksiPanel);
  el('tx-sumber').addEventListener('change', () => {
    const isCad = el('tx-sumber').value === 'cadangan';
    el('tx-alokasi-wrapper').classList.toggle('hidden', isCad);
    if (isCad) el('tx-alokasi').value = 0;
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

    const payload = {
      idempotencyKey: buatIdempotencyKey(petaniId, mtObj.id, jenis),
      petaniId,
      musimTanamId: mtObj.id,
      jenisPupuk: jenis,
      jumlahTebusKg: jumlah,
      dariGudangKg: sumber === 'gudang' ? jumlah : 0,
      dariCadanganKg: sumber === 'cadangan' ? jumlah : 0,
      alokasiKeCadanganKg: alokasi,
      catatan: el('tx-catatan').value.trim()
    };

    if (!navigator.onLine) {
      const q = ambilAntrean();
      q.push(payload);
      simpanAntrean(q);
      return showToast('Offline: transaksi disimpan ke antrean lokal.', 'warning');
    }

    const res = await simpanPenebusanSupabase(payload);
    if (!res.ok) return showToast('Gagal: ' + res.error, 'error');

    el('tx-jumlah').value = '';
    el('tx-alokasi').value = 0;
    el('tx-catatan').value = '';
    showToast('Transaksi penebusan berhasil disimpan!', 'success');
    await muatSemuaData();
  });

  // Buka 1 Karung Manual ke Cadangan
  window.openKarungToCadangan = function () {
    const jenis = el('manual-transfer-jenis').value;
    const curr = stokRows.find((x) => x.jenis_pupuk === jenis);
    if (!curr || Number(curr.stok_gudang_kg) < 50) return showToast(`Stok gudang ${jenis} kurang dari 50 kg!`, 'error');
    showConfirm(`Buka 1 Karung ${jenis} (50 kg)?`, `50 kg ${jenis} dipindahkan dari Gudang ke Stok Cadangan.`, async () => {
      await sb.from('stok_pupuk').update({
        stok_gudang_kg: Number(curr.stok_gudang_kg) - 50,
        stok_cadangan_kg: Number(curr.stok_cadangan_kg) + 50,
        updated_at: new Date().toISOString()
      }).eq('id', curr.id);
      await sb.from('mutasi_stok').insert({
        kios_id: currentProfile.kios_id, jenis_pupuk: jenis, tipe: 'BUKA_KARUNG_KE_CADANGAN',
        jumlah_kg: 50, catatan: 'Buka 1 karung manual ke cadangan', created_by: currentUser.id
      });
      showToast(`1 karung ${jenis} (50 kg) masuk ke Cadangan!`, 'success');
      await muatSemuaData();
    });
  };

  // Stok Masuk Gudang
  el('stok-karung').addEventListener('input', (e) => {
    const k = parseInt(e.target.value || 0, 10);
    el('stok-preview-kg').textContent = `${k * 50} kg`;
  });

  el('form-stok-masuk').addEventListener('submit', async (e) => {
    e.preventDefault();
    const jenis = el('stok-jenis').value;
    const karung = parseInt(el('stok-karung').value, 10);
    const kg = karung * 50;
    const ket = el('stok-ket').value.trim() || `Stok Masuk ${karung} karung`;
    const curr = stokRows.find((x) => x.jenis_pupuk === jenis);
    if (!curr) return;

    await sb.from('stok_pupuk').update({
      stok_gudang_kg: Number(curr.stok_gudang_kg) + kg,
      updated_at: new Date().toISOString()
    }).eq('id', curr.id);
    await sb.from('mutasi_stok').insert({
      kios_id: currentProfile.kios_id, jenis_pupuk: jenis, tipe: 'MASUK_GUDANG',
      jumlah_kg: kg, catatan: ket, created_by: currentUser.id
    });
    el('stok-karung').value = '';
    el('stok-preview-kg').textContent = '0 kg';
    el('stok-ket').value = '';
    showToast(`+${karung} karung ${jenis} (${kg} kg) ditambahkan.`, 'success');
    await muatSemuaData();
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
    const { error } = await sb.from('musim_tanam').upsert(rows, { onConflict: 'kios_id,tahun,kode_mt' });
    if (error) return showToast('Gagal menyimpan jadwal: ' + error.message, 'error');
    showToast('Jadwal musim tanam berhasil disimpan!', 'success');
    await loadMusimTanam();
    renderAll();
  });

  // Export CSV Monitoring
  el('btnExportCsv').addEventListener('click', () => {
    const header = ['Kelompok Tani', 'NIK', 'Nama', 'MT', 'Pupuk', 'Kuota (kg)', 'Terpakai (kg)', 'Sisa (kg)', 'Belum Menebus'];
    const lines = [header.join(',')];
    monitoringRows.forEach((r) => {
      lines.push([
        `"${(r.kelompok_tani || '').replace(/"/g, '""')}"`,
        `"'${r.nik}"`,
        `"${(r.nama || '').replace(/"/g, '""')}"`,
        r.kode_mt, r.jenis_pupuk, r.kuota_kg, r.terpakai_kg, r.sisa_kuota_kg, r.belum_menebus ? 'YA' : 'TIDAK'
      ].join(','));
    });
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `monitoring-sipupuk-${activeMT}.csv`;
    a.click();
  });

  // Import PDF e-RDKK
  el('pdf-import-input').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file || !window.pdfjsLib) return;
    const statusBox = el('pdf-import-status');
    statusBox.classList.remove('hidden');
    el('pdf-preview-text').textContent = `Membaca "${file.name}"...`;

    const buf = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
    parsedPdfRows = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const tc = await page.getTextContent();
      const text = tc.items.map((it) => it.str).join(' ');
      const mKel = text.match(/Kelompok\s*Tani\s*[:|]\s*([0-9A-Za-z\s]+?)(?=Subsektor|Komoditas|Kios|$)/i);
      const kelompok = mKel ? mKel[1].trim() : 'TIDAK TERDETEKSI';
      const reNik = /(\d{16})\s+([A-Z.\s']{2,40}?)(?=\s+\d+[.,]\d{3}|\s+\d{16}|$)/g;
      let m;
      while ((m = reNik.exec(text)) !== null) {
        parsedPdfRows.push({ nik: m[1], nama: m[2].trim(), kelompok_tani: kelompok });
      }
    }
    el('pdf-preview-text').innerHTML = `<b>Ditemukan ${parsedPdfRows.length} baris petani:</b><br>` +
      parsedPdfRows.slice(0, 8).map((r) => `${r.nik} — ${r.nama} (${r.kelompok_tani})`).join('<br>');
    el('btnUploadPdfData').classList.toggle('hidden', parsedPdfRows.length === 0);
  });

  el('btnUploadPdfData').addEventListener('click', async () => {
    if (!parsedPdfRows.length) return;
    const payload = parsedPdfRows.map((r) => ({ ...r, kios_id: currentProfile.kios_id }));
    const { error } = await sb.from('petani').upsert(payload, { onConflict: 'kios_id,nik' });
    if (error) return showToast('Gagal upload: ' + error.message, 'error');
    showToast(`${payload.length} data petani berhasil disimpan!`, 'success');
    el('btnUploadPdfData').classList.add('hidden');
    await muatSemuaData();
  });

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
