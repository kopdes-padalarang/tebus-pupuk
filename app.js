(() => {
  const cfg = window.SIPUPUK_CONFIG || {};
  const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
    auth: { persistSession: true, autoRefreshToken: true }
  });

  if (window.pdfjsLib) {
    pdfjsLib.GlobalWorkerOptions.workerSrc =
      'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  }

  let currentUser = null;
  let currentProfile = null;
  let realtimeChannel = null;
  let monitoringRows = [];
  let petaniCache = [];
  let mtMap = {};
  let parsedPdfRows = [];

  const QUEUE_KEY = 'sipupuk_pending_queue_v1';
  const el = (id) => document.getElementById(id);

  function fmtKg(n) {
    return Number(n || 0).toLocaleString('id-ID', { maximumFractionDigits: 2 });
  }

  function buatIdempotencyKey(petaniId, mtId, jenisPupuk) {
    const r = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return `tebus:${petaniId}:${mtId}:${jenisPupuk}:${r}`;
  }

  function terapkanHakAksesUI(role) {
    const isAdmin = role === 'admin';
    document.querySelectorAll('[data-role="admin-only"]').forEach((node) => {
      node.style.display = isAdmin ? '' : 'none';
    });
    el('roleBadge').textContent = isAdmin ? 'Mode: ADMIN' : 'Mode: PENGAWAS (Pantau Saja)';
  }

  async function loadProfileAndInit(user) {
    currentUser = user;
    const { data: profile, error } = await sb
      .from('profiles')
      .select('id, kios_id, nama_lengkap, role')
      .eq('id', user.id)
      .single();

    if (error) {
      alert('Profil user belum ada di tabel public.profiles: ' + error.message);
      await sb.auth.signOut();
      return;
    }

    currentProfile = profile;
    el('authScreen').classList.add('hidden');
    el('appScreen').classList.remove('hidden');
    el('headerSubtitle').textContent = `${profile.nama_lengkap} • Realtime Sync Aktif`;
    terapkanHakAksesUI(profile.role);

    await Promise.all([loadMusimTanam(), loadStokCards(), loadMonitoring()]);
    if (profile.role === 'admin') {
      await loadPetaniCache();
      await sinkronkanAntrean();
    }
    mulaiRealtimeSync(profile.kios_id);
  }

  async function loadMusimTanam() {
    const tahun = Number(el('filterTahun').value || cfg.TAHUN_AKTIF || 2026);
    const { data } = await sb
      .from('musim_tanam')
      .select('*')
      .eq('kios_id', currentProfile.kios_id)
      .eq('tahun', tahun);
    mtMap = {};
    (data || []).forEach((m) => { mtMap[m.kode_mt] = m; });
  }

  async function loadStokCards() {
    const { data } = await sb
      .from('stok_pupuk')
      .select('*')
      .eq('kios_id', currentProfile.kios_id)
      .order('jenis_pupuk');

    const wrap = el('stokCards');
    wrap.innerHTML = '';
    (data || []).forEach((s) => {
      const karung = (Number(s.stok_gudang_kg) / 50).toFixed(1);
      wrap.innerHTML += `
        <div class="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
          <div class="flex justify-between items-center">
            <h3 class="font-bold text-slate-800">${s.jenis_pupuk}</h3>
            <span class="text-xs px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 font-semibold">${karung} karung</span>
          </div>
          <div class="mt-3 grid grid-cols-2 gap-2 text-sm">
            <div class="bg-slate-50 rounded-lg p-2">
              <div class="text-xs text-slate-500">Stok Gudang</div>
              <div class="font-bold">${fmtKg(s.stok_gudang_kg)} kg</div>
            </div>
            <div class="bg-amber-50 rounded-lg p-2">
              <div class="text-xs text-amber-700">Stok Cadangan</div>
              <div class="font-bold text-amber-900">${fmtKg(s.stok_cadangan_kg)} kg</div>
            </div>
          </div>
        </div>
      `;
    });
  }

  async function loadMonitoring() {
    const tahun = Number(el('filterTahun').value || cfg.TAHUN_AKTIF || 2026);
    const kodeMt = el('filterMt').value;
    const kelompokTani = el('filterKelompok').value;
    const jenisPupuk = el('filterPupuk').value;
    const hanyaBelum = el('filterBelumMenebus').checked;
    const [sortBy, dir] = el('sortMonitoring').value.split(':');

    let query = sb
      .from('v_monitoring_pengawas')
      .select('*')
      .eq('tahun', tahun)
      .eq('kode_mt', kodeMt);

    if (kelompokTani !== 'ALL') query = query.eq('kelompok_tani', kelompokTani);
    if (jenisPupuk !== 'ALL') query = query.eq('jenis_pupuk', jenisPupuk);
    if (hanyaBelum) query = query.eq('belum_menebus', true);

    query = query.order(sortBy, { ascending: dir === 'asc' }).order('nama', { ascending: true });

    const { data, error } = await query;
    if (error) {
      console.error(error);
      return;
    }

    monitoringRows = data || [];
    el('monitoringCount').textContent = `${monitoringRows.length} baris`;

    // Isi opsi dropdown Kelompok Tani tanpa kehilangan pilihan saat ini
    const allGroups = [...new Set(monitoringRows.map((r) => r.kelompok_tani))].sort();
    const selKel = el('filterKelompok');
    if (selKel.options.length <= 1 && allGroups.length > 0) {
      allGroups.forEach((g) => {
        const opt = document.createElement('option');
        opt.value = g;
        opt.textContent = g;
        selKel.appendChild(opt);
      });
    }

    // Rekap per kelompok tani
    const mapGrp = {};
    let totalBelum = 0;
    monitoringRows.forEach((r) => {
      const g = r.kelompok_tani || 'TANPA KELOMPOK';
      if (!mapGrp[g]) {
        mapGrp[g] = { g, kuota: 0, terpakai: 0, sisa: 0, belum: 0, petani: new Set() };
      }
      mapGrp[g].kuota += Number(r.kuota_kg || 0);
      mapGrp[g].terpakai += Number(r.terpakai_kg || 0);
      mapGrp[g].sisa += Number(r.sisa_kuota_kg || 0);
      if (r.belum_menebus) {
        mapGrp[g].belum += 1;
        totalBelum += 1;
      }
      mapGrp[g].petani.add(r.petani_id);
    });

    el('rekapKelompokBody').innerHTML = Object.values(mapGrp)
      .sort((a, b) => a.g.localeCompare(b.g))
      .map((item) => `
        <tr>
          <td class="px-4 py-2 font-medium">${item.g}</td>
          <td class="px-4 py-2 text-right">${item.petani.size}</td>
          <td class="px-4 py-2 text-right">${fmtKg(item.kuota)}</td>
          <td class="px-4 py-2 text-right">${fmtKg(item.terpakai)}</td>
          <td class="px-4 py-2 text-right font-semibold">${fmtKg(item.sisa)}</td>
          <td class="px-4 py-2 text-right ${item.belum > 0 ? 'text-amber-700 font-bold' : ''}">${item.belum}</td>
        </tr>
      `).join('') || `<tr><td colspan="6" class="px-4 py-4 text-center text-slate-400">Belum ada data kuota.</td></tr>`;

    el('monitoringBody').innerHTML = monitoringRows.map((r) => `
      <tr>
        <td class="px-4 py-2 text-xs">${r.kelompok_tani}</td>
        <td class="px-4 py-2 text-xs font-mono">${r.nik}</td>
        <td class="px-4 py-2 font-medium">${r.nama}</td>
        <td class="px-4 py-2">${r.jenis_pupuk}</td>
        <td class="px-4 py-2 text-right">${fmtKg(r.kuota_kg)}</td>
        <td class="px-4 py-2 text-right">${fmtKg(r.terpakai_kg)}</td>
        <td class="px-4 py-2 text-right font-semibold">${fmtKg(r.sisa_kuota_kg)}</td>
        <td class="px-4 py-2 text-center">
          <span class="text-xs px-2 py-0.5 rounded-full font-semibold ${r.belum_menebus ? 'bg-amber-100 text-amber-800' : 'bg-emerald-100 text-emerald-800'}">
            ${r.belum_menebus ? 'Belum' : 'Sudah/Sebagian'}
          </span>
        </td>
      </tr>
    `).join('') || `<tr><td colspan="8" class="px-4 py-4 text-center text-slate-400">Tidak ada data yang cocok.</td></tr>`;

    // Peringatan 2 bulan terakhir
    const mtObj = mtMap[kodeMt];
    const banner = el('warningBanner');
    if (mtObj && totalBelum > 0) {
      const sisaHari = Math.ceil((new Date(mtObj.tgl_selesai) - new Date()) / 86400000);
      if (sisaHari <= 60 && sisaHari >= 0) {
        banner.classList.remove('hidden');
        banner.innerHTML = `<b>Peringatan ${kodeMt}:</b> Sisa <b>${sisaHari} hari</b> sebelum musim tanam berakhir (${mtObj.tgl_selesai}). Terdapat <b>${totalBelum} baris kuota</b> petani yang belum menebus.`;
      } else {
        banner.classList.add('hidden');
      }
    } else {
      banner.classList.add('hidden');
    }
  }

  async function loadPetaniCache() {
    const { data } = await sb
      .from('petani')
      .select('id, nik, nama, kelompok_tani')
      .eq('kios_id', currentProfile.kios_id)
      .order('nama');
    petaniCache = data || [];
  }

  function mulaiRealtimeSync(kiosId) {
    if (realtimeChannel) sb.removeChannel(realtimeChannel);
    realtimeChannel = sb
      .channel(`sipupuk-kios-${kiosId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'stok_pupuk', filter: `kios_id=eq.${kiosId}` }, () => loadStokCards())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'kuota_mt', filter: `kios_id=eq.${kiosId}` }, () => loadMonitoring())
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'transaksi_penebusan', filter: `kios_id=eq.${kiosId}` }, () => {
        loadStokCards();
        loadMonitoring();
      })
      .subscribe();
  }

  function ambilAntrean() {
    return JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
  }
  function simpanAntrean(items) {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(items));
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
  }

  // Event Listeners

  // Toggle lihat/sembunyikan password
  const btnTogglePassword = el('btnTogglePassword');
  if (btnTogglePassword) {
    btnTogglePassword.addEventListener('click', () => {
      const pwInput = el('loginPassword');
      const isHidden = pwInput.type === 'password';
      pwInput.type = isHidden ? 'text' : 'password';
      el('iconEyeOpen').classList.toggle('hidden', isHidden);
      el('iconEyeClosed').classList.toggle('hidden', !isHidden);
      btnTogglePassword.setAttribute('aria-label', isHidden ? 'Sembunyikan password' : 'Lihat password');
    });
  }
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

  el('btnLogout').addEventListener('click', async () => {
    if (realtimeChannel) sb.removeChannel(realtimeChannel);
    await sb.auth.signOut();
    location.reload();
  });

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => {
        b.classList.remove('bg-emerald-600', 'text-white');
        b.classList.add('bg-white', 'border', 'border-slate-200');
      });
      btn.classList.add('bg-emerald-600', 'text-white');
      btn.classList.remove('bg-white', 'border', 'border-slate-200');
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.add('hidden'));
      el(`tab-${btn.dataset.tab}`).classList.remove('hidden');
    });
  });

  ['filterTahun', 'filterMt', 'filterKelompok', 'filterPupuk', 'sortMonitoring', 'filterBelumMenebus'].forEach((id) => {
    el(id).addEventListener('change', async () => {
      if (id === 'filterTahun') await loadMusimTanam();
      await loadMonitoring();
    });
  });

  el('btnExportCsv').addEventListener('click', () => {
    const header = ['Kelompok Tani', 'NIK', 'Nama', 'MT', 'Pupuk', 'Kuota (kg)', 'Terpakai (kg)', 'Sisa (kg)', 'Belum Menebus'];
    const lines = [header.join(',')];
    monitoringRows.forEach((r) => {
      lines.push([
        `"${(r.kelompok_tani || '').replace(/"/g, '""')}"`,
        `"'${r.nik}"`,
        `"${(r.nama || '').replace(/"/g, '""')}"`,
        r.kode_mt,
        r.jenis_pupuk,
        r.kuota_kg,
        r.terpakai_kg,
        r.sisa_kuota_kg,
        r.belum_menebus ? 'YA' : 'TIDAK'
      ].join(','));
    });
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `monitoring-sipupuk-${el('filterMt').value}.csv`;
    a.click();
  });

  // Live search petani (Nama / NIK)
  el('searchPetaniInput').addEventListener('input', () => {
    const q = el('searchPetaniInput').value.trim().toLowerCase();
    const list = el('searchPetaniList');
    if (!q) { list.classList.add('hidden'); return; }
    const hits = petaniCache.filter((p) =>
      p.nama.toLowerCase().includes(q) || p.nik.includes(q)
    ).slice(0, 15);
    list.innerHTML = hits.map((p) => `
      <button type="button" data-id="${p.id}" class="w-full text-left px-3 py-2 hover:bg-emerald-50 text-sm border-b border-slate-100">
        <b>${p.nama}</b> <span class="text-xs text-slate-500">(${p.nik}) — ${p.kelompok_tani || '-'}</span>
      </button>
    `).join('') || `<div class="px-3 py-2 text-xs text-slate-400">Tidak ditemukan</div>`;
    list.classList.remove('hidden');
    list.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => {
        const picked = petaniCache.find((x) => x.id === b.dataset.id);
        el('selectedPetaniId').value = picked.id;
        el('searchPetaniInput').value = `${picked.nama} (${picked.nik})`;
        el('selectedPetaniInfo').textContent = `Terpilih: ${picked.nama} • ${picked.kelompok_tani || '-'}`;
        list.classList.add('hidden');
      });
    });
  });

  el('penebusanForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const petaniId = el('selectedPetaniId').value;
    const kodeMt = el('trxMt').value;
    const mtObj = mtMap[kodeMt];
    if (!petaniId) { el('trxStatus').textContent = 'Pilih petani terlebih dahulu.'; return; }
    if (!mtObj) { el('trxStatus').textContent = `Jadwal ${kodeMt} belum ada di database.`; return; }

    const payload = {
      idempotencyKey: buatIdempotencyKey(petaniId, mtObj.id, el('trxPupuk').value),
      petaniId,
      musimTanamId: mtObj.id,
      jenisPupuk: el('trxPupuk').value,
      jumlahTebusKg: Number(el('trxJumlah').value),
      dariGudangKg: Number(el('trxGudang').value),
      dariCadanganKg: Number(el('trxCadangan').value),
      alokasiKeCadanganKg: Number(el('trxAlokasi').value || 0),
      catatan: el('trxCatatan').value.trim()
    };

    if (!navigator.onLine) {
      const q = ambilAntrean();
      q.push(payload);
      simpanAntrean(q);
      el('trxStatus').className = 'text-sm text-amber-700';
      el('trxStatus').textContent = 'Offline: transaksi disimpan ke antrean lokal dan akan tersinkron saat online.';
      return;
    }

    const res = await simpanPenebusanSupabase(payload);
    if (res.ok) {
      el('trxStatus').className = 'text-sm text-emerald-700 font-semibold';
      el('trxStatus').textContent = 'Penebusan berhasil disimpan!';
      el('penebusanForm').reset();
      el('selectedPetaniId').value = '';
      el('selectedPetaniInfo').textContent = '';
      await Promise.all([loadStokCards(), loadMonitoring()]);
    } else {
      el('trxStatus').className = 'text-sm text-red-600';
      el('trxStatus').textContent = 'Gagal: ' + res.error;
    }
  });

  el('stokForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const jenis = el('stokPupuk').value;
    const tipe = el('stokTipe').value;
    const qty = Number(el('stokJumlah').value);
    const catatan = el('stokCatatan').value.trim();

    const { data: curr } = await sb
      .from('stok_pupuk')
      .select('*')
      .eq('kios_id', currentProfile.kios_id)
      .eq('jenis_pupuk', jenis)
      .single();

    if (!curr) return;
    const newGudang = tipe === 'MASUK_GUDANG' ? Number(curr.stok_gudang_kg) + qty : Number(curr.stok_gudang_kg) - qty;
    const newCad = tipe === 'BUKA_KARUNG_KE_CADANGAN' ? Number(curr.stok_cadangan_kg) + qty : Number(curr.stok_cadangan_kg);

    if (newGudang < 0) {
      el('stokStatus').className = 'text-sm text-red-600';
      el('stokStatus').textContent = 'Stok gudang tidak mencukupi.';
      return;
    }

    await sb.from('stok_pupuk').update({ stok_gudang_kg: newGudang, stok_cadangan_kg: newCad, updated_at: new Date().toISOString() }).eq('id', curr.id);
    await sb.from('mutasi_stok').insert({ kios_id: currentProfile.kios_id, jenis_pupuk: jenis, tipe, jumlah_kg: qty, catatan, created_by: currentUser.id });
    el('stokStatus').className = 'text-sm text-emerald-700 font-semibold';
    el('stokStatus').textContent = 'Stok berhasil diperbarui!';
    await loadStokCards();
  });

  // Ekstraksi PDF e-RDKK dasar (Kelompok Tani + NIK + Nama)
  el('pdfFileInput').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file || !window.pdfjsLib) return;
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
    const prev = el('pdfPreview');
    prev.classList.remove('hidden');
    prev.innerHTML = `<b>Ditemukan ${parsedPdfRows.length} baris petani:</b><br>` +
      parsedPdfRows.slice(0, 10).map((r) => `${r.nik} — ${r.nama} (${r.kelompok_tani})`).join('<br>');
    el('btnUploadPdfData').classList.toggle('hidden', parsedPdfRows.length === 0);
  });

  el('btnUploadPdfData').addEventListener('click', async () => {
    if (!parsedPdfRows.length) return;
    const payload = parsedPdfRows.map((r) => ({ ...r, kios_id: currentProfile.kios_id }));
    const { error } = await sb.from('petani').upsert(payload, { onConflict: 'kios_id,nik' });
    if (error) {
      el('pdfStatus').className = 'text-sm text-red-600';
      el('pdfStatus').textContent = 'Gagal upload: ' + error.message;
    } else {
      el('pdfStatus').className = 'text-sm text-emerald-700 font-semibold';
      el('pdfStatus').textContent = `${payload.length} data petani berhasil di-upsert ke database.`;
      await loadPetaniCache();
    }
  });

  window.addEventListener('online', () => {
    el('onlineBadge').textContent = 'Online';
    el('onlineBadge').className = 'text-xs bg-emerald-500 px-2.5 py-1 rounded-full';
    sinkronkanAntrean();
  });
  window.addEventListener('offline', () => {
    el('onlineBadge').textContent = 'Offline';
    el('onlineBadge').className = 'text-xs bg-amber-500 px-2.5 py-1 rounded-full';
  });

  // Cek sesi tersimpan
  sb.auth.getSession().then(({ data }) => {
    if (data?.session?.user) loadProfileAndInit(data.session.user);
  });
})();
