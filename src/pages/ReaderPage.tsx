import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api, fmtSize } from '../api';
import { getCachedThumbs } from '../lib/galleryMemo';

export default function ReaderPage({ gid, token, startIndex, title, nav, toast, settings, listReturn }: any) {
  const [pages, setPages] = useState<any[]>([]);
  // 旧版本存过 'fit' 这类已废弃的值，必须校验，否则 CSS 类名对不上导致缩放完全失效
  const VALID_MODES = ['fit', 'height', 'width', 'orig'] as const;
  const pickMode = (v: any) => (VALID_MODES as readonly string[]).includes(v) ? v : 'fit';
  const [mode, setMode] = useState<'fit' | 'height' | 'width' | 'orig'>(pickMode(settings?.reader?.mode) as any);
  const [continuous, setContinuous] = useState(false);
  const [idx, setIdx] = useState(startIndex || 0);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [cur, setCur] = useState<any>(null);
  const [imgErr, setImgErr] = useState('');
  const [showBar, setShowBar] = useState(true);
  const cacheRef = useRef<Map<number, any>>(new Map());
  // 当前页的实时引用：并发请求回来时必须拿它判断，闭包里的 idx 是旧值
  const idxRef = useRef(idx);
  useEffect(() => { idxRef.current = idx; }, [idx]);
  const stageRef = useRef<HTMLDivElement>(null);
  // 左侧缩略图栏：优先复用详情页已缓存的 thumbs，不够再按批拉
  const [sbThumbs, setSbThumbs] = useState<any[]>([]);
  const [sbPage, setSbPage] = useState(0);
  const [sbBusy, setSbBusy] = useState(false);
  const [showSidebar, setShowSidebar] = useState(true);
  const [retryTick, setRetryTick] = useState(0);    // 用于强制重新拉取当前页
  const [retryCount, setRetryCount] = useState(0);  // 当前页已自动重试次数
  const [imgLoading, setImgLoading] = useState(false);
  // 当前这张图的下载进度（主进程在 ehimg:// 下载过程中推送）
  const [dlProgress, setDlProgress] = useState<{ received: number; total: number } | null>(null);
  const imgSrcRef = useRef('');
  const sbRef = useRef<HTMLDivElement>(null);
  const sbBusyRef = useRef(false);

  useEffect(() => {
    (async () => {
      setLoading(true);
      const r = await api.pages(gid, token);
      setLoading(false);
      if (!r.ok) { setErr(r.error); return; }
      const list = (r.data.pages || []).slice().sort((a: any, b: any) => (a.index || 0) - (b.index || 0));
      setPages(list.map((p: any) => ({ ...p, gid, token, title })));
      if (!list.length) setErr('无法获取页面列表（可能需要登录）');
    })();
  }, [gid, token]);

  // 合集模式：滚动窗口 + 搜索列表续页
  const collection = !!(listReturn && listReturn.collection);
  const searchCtx = (listReturn && listReturn.search) || null;
  const [dynList, setDynList] = useState<any[]>(() => (listReturn && Array.isArray(listReturn.list) ? listReturn.list : []));
  const nextCursorRef = useRef<string>((searchCtx && searchCtx.next) || '');
  const searchBusyRef = useRef(false);
  const appendedUpToRef = useRef(-1);   // 已追加到 list 的哪个索引（滚动窗口游标）

  // 列表已经吃到末尾、且还有搜索下一页 → 拉下一页追加（合集模式专用）
  useEffect(() => {
    if (!collection || !searchCtx) return;
    if (appendedUpToRef.current < dynList.length - 1) return;   // 还没追加到列表末尾
    if (!nextCursorRef.current) return;
    if (searchBusyRef.current) return;
    searchBusyRef.current = true;
    let stopped = false;
    (async () => {
      try {
        const r = await api.search({ query: searchCtx.query || '', cats: [], fCats: searchCtx.fCats, disableFilters: !!searchCtx.noFilter, cursor: nextCursorRef.current });
        if (stopped) return;
        if (r.ok) {
          const items = (r.items || []).map((x: any) => ({ gid: x.gid, token: x.token, title: x.title }));
          nextCursorRef.current = r.next || '';
          if (items.length) setDynList((prev) => [...prev, ...items]);
        }
      } catch (e) {}
      searchBusyRef.current = false;
    })();
    return () => { stopped = true; };
  }, [collection, dynList, searchCtx, pages.length]);

  useEffect(() => {
    if (!collection || !pages.length) return;
    const list = dynList;
    const curGid = (pages[idx] && pages[idx].gid) || gid;
    const curPos = list.findIndex((x: any) => String(x.gid) === String(curGid));
    if (curPos < 0) return;
    // 滚动窗口：始终保证「当前图集之后还有 10 本」；翻到下一本时自动补一本
    const targetEnd = Math.min(list.length - 1, curPos + 10);
    if (appendedUpToRef.current < curPos) appendedUpToRef.current = curPos;
    if (appendedUpToRef.current >= targetEnd) return;
    let stopped = false;
    (async () => {
      const added: any[] = [];
      let next = appendedUpToRef.current + 1;
      let lastDone = appendedUpToRef.current;
      const CONC = 3;   // 并发拉 3 本的页列表，否则翻到新图集要等十几秒
      const worker = async () => {
        while (!stopped) {
          const i = next++;
          if (i > targetEnd) return;
          const g = list[i];
          if (g) {
            try {
              const r = await api.pages(g.gid, g.token);
              if (r.ok) {
                const ps = (r.data.pages || []).slice().sort((a: any, b: any) => (a.index || 0) - (b.index || 0))
                  .map((p: any) => ({ ...p, gid: g.gid, token: g.token, title: g.title }));
                added.push(...ps);
              }
            } catch (e) {}
          }
          lastDone = Math.max(lastDone, i);
          appendedUpToRef.current = lastDone;
        }
      };
      await Promise.all(Array.from({ length: CONC }, worker));
      if (stopped || !added.length) return;
      // 一次性合并，避免每拉一本就 setPages 触发 effect 重启
      setPages((prev) => {
        const have = new Set(prev.map((x: any) => x.gid + '/' + x.index));
        return [...prev, ...added.filter((x: any) => !have.has(x.gid + '/' + x.index))];
      });
    })();
    return () => { stopped = true; };
  }, [collection, gid, idx, pages, dynList]);
  const loadSb = useCallback(async (p: number, replace = false) => {
    if (sbBusyRef.current) return;
    sbBusyRef.current = true;
    setSbBusy(true);
    try {
      // 超时兜底：请求悬挂时不能让「加载中」永远卡住
      const r = await Promise.race([
        api.thumbs(gid, token, p) as any,
        new Promise((_, rej) => setTimeout(() => rej(new Error('thumb timeout')), 12000)),
      ]) as any;
      if (r.ok && r.data && r.data.thumbs) {
        const list = r.data.thumbs;
        setSbThumbs((prev) => {
          if (replace) return list;
          const have = new Set(prev.map((x: any) => x.index));
          return [...prev, ...list.filter((x: any) => !have.has(x.index))].sort((a: any, b: any) => a.index - b.index);
        });
        setSbPage(p);
      }
    } catch (e) {}
    sbBusyRef.current = false;
    setSbBusy(false);
  }, [gid, token]);

  // 合集模式：后台把每个图集的缩略图批次合并进 pages（侧栏用）
  const thumbsLoadedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!collection || !pages.length) return;
    let stopped = false;
    (async () => {
      const groups = new Map<string, { gid: string; token: string; total: number }>();
      for (const p of pages) {
        const k = p.gid + '/' + p.token;
        if (!groups.has(k)) groups.set(k, { gid: p.gid, token: p.token, total: 0 });
        groups.get(k)!.total++;
      }
      for (const { gid: g2, token: t2, total } of groups.values()) {
        if (stopped) return;
        if (thumbsLoadedRef.current.has(g2)) continue;
        thumbsLoadedRef.current.add(g2);
        const batches = Math.ceil(total / 20);
        for (let b = 0; b < batches; b++) {
          if (stopped) return;
          try {
            const r = await api.thumbs(g2, t2, b);
            if (!r.ok || !r.data) break;
            const map = new Map<number, any>((r.data.thumbs || []).map((t: any) => [t.index, t] as [number, any]));
            setPages((prev) => prev.map((x: any) => {
              if (x.gid !== g2) return x;
              const t = map.get(x.index);
              return t ? { ...x, thumb: t.thumb, thumbInfo: t } : x;
            }));
          } catch (e) {}
          await new Promise((r2) => setTimeout(r2, 100));
        }
      }
    })();
    return () => { stopped = true; };
  }, [collection, pages.length]);

  useEffect(() => {
    const cached = getCachedThumbs(gid, token);
    if (cached.length) { setSbThumbs(cached); setSbPage(0); }
    else loadSb(0, true);
  }, [gid, token, loadSb]);

  /** 强制重新加载当前页：清掉内存里的解析结果再重拉（缓存文件缺失/链接过期时用） */
  const reloadCurrent = useCallback(() => {
    const i = idxRef.current;
    cacheRef.current.delete(i);
    setCur(null);
    setImgErr('');
    setRetryCount(0);
    setRetryTick((t) => t + 1);
  }, []);

  // 换页/换图源时重置加载态
  useEffect(() => { setImgLoading(true); }, [idx, retryTick]);

  // 监听图片下载进度：只认当前显示的那张（按 URL 匹配）
  useEffect(() => {
    setDlProgress(null);
    const off = (api as any).onImgProgress?.((d: any) => {
      if (!d || !d.url) return;
      const enc = encodeURIComponent(d.url);
      if (imgSrcRef.current && imgSrcRef.current.includes(enc)) {
        setDlProgress({ received: d.received || 0, total: d.total || 0 });
      }
    });
    return () => { try { off && off(); } catch (e) {} };
  }, [idx]);

  const fetchPage = useCallback(async (i: number) => {
    if (i < 0 || i >= pages.length) return;
    // 缓存命中也要确认「这就是当前页」——快速翻页时旧页的缓存不能覆盖新页
    if (cacheRef.current.has(i)) {
      if (i === idxRef.current) setCur(cacheRef.current.get(i));
      return;
    }
    const p = pages[i];
    try {
      const r = await api.image(p.pageToken, p.gid || gid, p.index || i + 1);
      if (r.ok) {
        cacheRef.current.set(i, { ...r.data, idx: i, gid: p.gid || gid });
        // 只有请求回来时仍停留在这一页，才允许上屏（防止后发先至的旧请求覆盖）
        if (i === idxRef.current) setCur({ ...r.data, idx: i, gid: p.gid || gid });
      } else if (i === idxRef.current) {
        setImgErr(r.error);
      }
    } catch (e: any) { if (i === idxRef.current) setImgErr(e.message); }
  }, [pages, gid]);

  useEffect(() => { if (pages.length) fetchPage(idx); }, [idx, pages, retryTick]);

  // 预载：解析后续页的图片地址，并让主进程把图片真正落盘到缓存
  // 旧实现只解析 URL、不下图片，翻页时仍然要现下，等于没预载
  useEffect(() => {
    if (!pages.length) return;
    const AHEAD = 10;     // 后面 10 张（合集模式下按合并后的虚拟序列预载，可跨图集）
    const BEHIND = 2;     // 前面 2 张（回看用）
    const CONCURRENCY = 3; // 并发上限，避免触发站点限流
    const targets: number[] = [];
    for (let k = 1; k <= AHEAD; k++) if (idx + k < pages.length) targets.push(idx + k);
    for (let k = 1; k <= BEHIND; k++) if (idx - k >= 0) targets.push(idx - k);
    const queue = targets.filter((n) => !cacheRef.current.has(n));
    if (!queue.length) return;

    let stopped = false;
    let cursor = 0;
    const worker = async () => {
      while (!stopped && cursor < queue.length) {
        const n = queue[cursor++];
        const p = pages[n];
        try {
          const rr = await api.image(p.pageToken, p.gid || gid, p.index || n + 1, { prefetch: true });
          if (rr.ok) cacheRef.current.set(n, { ...rr.data, idx: n, gid: p.gid || gid });   // 数据有效就保留，不因翻页丢弃
        } catch (e) {}
      }
    };
    Promise.all(Array.from({ length: CONCURRENCY }, worker)).catch(() => {});
    return () => { stopped = true; };
  }, [idx, pages, gid, collection]);

  // 侧栏滚到底继续加载；当前页变化时把高亮项滚进视野
  useEffect(() => {
    const el = sbRef.current;
    if (!el || !showSidebar) return;
    const onScroll = () => {
      if (sbBusyRef.current) return;
      if (el.scrollHeight - el.scrollTop - el.clientHeight > 200) return;
      if (collection) return;   // 合集模式的侧栏用 pages 自带缩略图，不需要再按批拉 sbThumbs
      if (sbThumbs.length >= pages.length) return;
      loadSb(sbPage + 1);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [sbThumbs.length, sbPage, pages.length, showSidebar, loadSb, collection]);

  useEffect(() => {
    if (!showSidebar) return;
    const el = sbRef.current?.querySelector('.sb-thumb.active') as HTMLElement | null;
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
  }, [idx, showSidebar]);

  // 列表顺序：用于在最后一页无缝切到下一个图集
  const navList = (listReturn && listReturn.list) || [];
  const navPos = navList.findIndex((x: any) => String(x.gid) === String(gid));
  // 合集模式下禁用图集切换（连续浏览，翻到末尾应靠追加续页，不是跳集）
  const nextGallery = collection ? null : (navPos >= 0 && navPos < navList.length - 1 ? navList[navPos + 1] : null);
  const prevGallery = collection ? null : (navPos > 0 ? navList[navPos - 1] : null);

  // PageUp / PageDown：直接切换列表里的上一个 / 下一个图集（与当前页码无关）
  const switchGallery = useCallback((dir: number) => {
    if (collection) { toast('合集模式下已禁用图集切换'); return; }
    const target = dir > 0 ? nextGallery : prevGallery;
    if (!target) { toast(dir > 0 ? '已经是列表最后一个图集' : '已经是列表第一个图集'); return; }
    nav({ name: 'reader', gid: target.gid, token: target.token, index: 0, title: target.title });
  }, [collection, nextGallery, prevGallery, nav, toast]);

  // 相对步进：用 idxRef 取实时页，避免同一渲染帧内连点多次只前进一页
  const step = useCallback((delta: number) => {
    const curIdx = idxRef.current;
    // 最后一页继续前进 → 切到列表里的下一个图集第一页
    if (delta > 0 && curIdx >= pages.length - 1 && nextGallery) {
      nav({ name: 'reader', gid: nextGallery.gid, token: nextGallery.token, index: 0, title: nextGallery.title });
      return curIdx;
    }
    const n = Math.max(0, Math.min(pages.length - 1, curIdx + delta));
    idxRef.current = n;
    setIdx(n);
    setCur((c: any) => (c && c.idx === n ? c : null));
    setImgErr('');
    if (pages.length) api.libSetRead((pages[n] && pages[n].gid) || gid, (pages[n] && pages[n].index) || n + 1, pages.length);
    if (stageRef.current) stageRef.current.scrollTop = 0;
    return n;
  }, [pages.length, gid, nextGallery, nav]);

  const go = useCallback((n: number) => {
    if (n < 0 || n >= pages.length) return;
    idxRef.current = n;      // 立刻生效，避免并发请求用旧页判断
    setRetryCount(0);
    setIdx(n);
    setCur((c: any) => (c && c.idx === n ? c : null));   // 清掉不属于新页的画面
    setImgErr('');
    if (pages.length) api.libSetRead((pages[n] && pages[n].gid) || gid, (pages[n] && pages[n].index) || n + 1, pages.length);
    if (stageRef.current) stageRef.current.scrollTop = 0;
  }, [pages.length, gid]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'ArrowRight' || e.key === 'd') { e.preventDefault(); step(1); }
      else if (e.key === 'ArrowLeft' || e.key === 'a') { e.preventDefault(); step(-1); }
      else if (e.key === 'PageDown') { e.preventDefault(); switchGallery(1); }
      else if (e.key === 'PageUp') { e.preventDefault(); switchGallery(-1); }
      else if (e.key === 'Home') { e.preventDefault(); go(0); }
      else if (e.key === 'End') { e.preventDefault(); go(pages.length - 1); }
      else if (e.key === 'Escape') { nav({ name: 'gallery', gid, token }); }
      else if (e.key === 'f' || e.key === 'F') { toggleFullscreen(); }
      else if (e.key === 'w' || e.key === 'W') { chooseMode(((() => { const order = ['fit', 'height', 'width', 'orig']; return order[(order.indexOf(mode) + 1) % order.length]; })())); }
      else if (e.key === ' ') { e.preventDefault(); step(1); }
      else if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C')) {
        e.preventDefault();
        const c = cacheRef.current.get(idx);
        if (!c) { toast('当前页还没加载完成'); return; }
        (async () => {
          try {
            // 1) 原图字节直传：PNG/JPEG 主进程可直接解码
            const r0 = await api.copyImage({ gid, key: c.local ? c.key : '', ext: c.local ? c.ext : '', src: c.local ? '' : (c.src || '') });
            if (r0 && r0.ok) { toast('已复制图片到剪贴板'); return; }
            // 主进程失败：直接把真实原因抛出来（不再用 canvas 兜底掩盖）
            toast('复制失败：' + ((r0 && r0.error) || '未知错误'));
            return;
            // 2) webp 等主进程解不了的格式：渲染进程用 Chromium 解码后转 PNG
            const url = c.local ? api.imgKey(c.key, c.ext, gid) : api.img(c.src, gid);
            const im = new Image();
            im.crossOrigin = 'anonymous';
            await new Promise<void>((res, rej) => {
              im.onload = () => res();
              im.onerror = () => rej(new Error('图片加载失败'));
              im.src = url;
            });
            const canvas = document.createElement('canvas');
            canvas.width = im.naturalWidth; canvas.height = im.naturalHeight;
            const g2d = canvas.getContext('2d');
            if (!g2d) throw new Error('canvas 不可用');
            g2d.drawImage(im, 0, 0);
            const png = await new Promise<Blob>((res, rej) => canvas.toBlob((b) => b ? res(b) : rej(new Error('canvas 导出失败')), 'image/png'));
            const buf = await png.arrayBuffer();
            const r = await api.copyImageBuffer(buf);
            toast(r && r.ok ? '已复制图片到剪贴板' : ('复制失败：' + ((r && r.error) || '未知错误')));
          } catch (err: any) {
            toast('复制失败：' + err.message);
          }
        })();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [idx, pages.length, go, cur, switchGallery]);

  // 切换缩放模式并持久化到设置
  const chooseMode = (m: any) => {
    setMode(m);
    try { api.saveSettings({ reader: { ...(settings?.reader || {}), mode: m } }); } catch (e) {}
  };

  // 另存当前页：优先用已落盘的缓存文件，缓存没有就先下载再弹另存为
  const [saving, setSaving] = useState(false);
  const saveCurrent = async () => {
    if (!curOk || !cur) { toast('当前页还没加载完成'); return; }
    setSaving(true);
    try {
      const r = await api.saveImage({
        gid, title,
        index: idx + 1,
        key: cur.local ? cur.key : '',
        ext: cur.local ? cur.ext : '',
        src: cur.local ? '' : (cur.src || '')
      });
      if (r.ok) toast('已保存到 ' + r.path);
      else if (!r.canceled) toast('保存失败：' + (r.error || '未知错误'));
    } catch (e: any) { toast('保存失败：' + e.message); }
    setSaving(false);
  };

  const toggleFullscreen = () => {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen();
    else document.exitFullscreen();
  };

  // 连续模式：加载所有已访问页
  const [loadedContinuous, setLoadedContinuous] = useState<number[]>([]);
  useEffect(() => {
    if (continuous) setLoadedContinuous(Array.from({ length: pages.length }, (_, i) => i));
  }, [continuous, pages.length]);

  if (loading) return <div className="reader"><div className="bar"><button className="btn sm" onClick={() => nav({ name: 'gallery', gid, token })}>返回</button></div><div className="stage"><div className="spinner" /></div></div>;
  if (err) return <div className="reader"><div className="bar"><button className="btn sm" onClick={() => nav({ name: 'gallery', gid, token })}>返回</button><span>{title}</span></div><div className="stage"><div className="warnbox">{err}</div></div></div>;

  // local: 主进程已按缓存键命中，直接读本地文件（零网络）
  // 只有「当前页自己的数据」才允许上屏，彻底杜绝预览与主图不一致
  const curOk = cur && (cur.idx === undefined || cur.idx === idx);
  const curGid = (cur && cur.gid) || gid;
  const imgSrc = curOk ? (cur.local ? api.imgKey(cur.key, cur.ext, curGid) : (cur.src ? api.img(cur.src, curGid) : '')) : '';

  imgSrcRef.current = imgSrc;
  const dlPct = dlProgress && dlProgress.total > 0 ? Math.min(100, (dlProgress.received / dlProgress.total) * 100) : null;

  return (
    <div className={'reader mode-' + mode + (continuous ? ' continuous' : '') + (showSidebar ? ' has-sidebar' : '')}>
      {showSidebar && (
        <aside className="sb" ref={sbRef}>
          {(collection ? pages.map((p: any, i: number) => ({ index: i + 1, thumb: p.thumb, bgX: p.thumbInfo && p.thumbInfo.bgX, bgY: p.thumbInfo && p.thumbInfo.bgY, w: p.thumbInfo && p.thumbInfo.w, h: p.thumbInfo && p.thumbInfo.h, gid: p.gid })) : sbThumbs).map((t: any) => {
            const w = t.w || 200, h = t.h || 283;
            const scale = 104 / w;
            return (
              <div
                key={t.index + '@' + (t.gid || '')}
                className={'sb-thumb' + (t.index - 1 === idx ? ' active' : '')}
                style={{ height: Math.round(104 * (h / w)) }}
                onClick={(e) => { e.stopPropagation(); go(t.index - 1); }}
                title={'第 ' + t.index + ' 页'}
                data-i={t.index}
              >
                <div
                  className="sb-inner"
                  style={{
                    width: w, height: h,
                    backgroundImage: t.thumb ? 'url(' + api.img(t.thumb, t.gid || gid) + ')' : 'none',
                    backgroundPosition: (t.bgX || 0) + 'px ' + (t.bgY || 0) + 'px',
                    transform: 'scale(' + scale + ')',
                  }}
                />
              </div>
            );
          })}
          {sbBusy && <div className="sb-more">加载中…</div>}
        </aside>
      )}
      <div className="main">
      {showBar && (
      <div className="bar">
        <button className="btn sm" onClick={() => nav({ name: 'gallery', gid, token })}>← 返回图集</button>
        <button className="btn sm" onClick={() => nav(listReturn || { name: 'search', query: '' })}>← 列表</button>
        <span className="mono" style={{ maxWidth: 380, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{title}</span>
        <div className="row" style={{ marginLeft: 'auto' }}>
          <button className="btn sm" onClick={() => step(-1)} disabled={idx <= 0}>◀</button>
          <input type="number" value={idx + 1} min={1} max={pages.length}
            onChange={(e) => go(Math.max(0, Math.min(pages.length - 1, parseInt(e.target.value, 10) - 1)))}
            style={{ width: 58, background: 'var(--bg-3)', border: '1px solid var(--line)', borderRadius: 6, padding: '3px 6px', textAlign: 'center' }} />
          <span className="hint">/ {pages.length}</span>
          <button className="btn sm" onClick={() => step(1)} disabled={idx >= pages.length - 1 && !nextGallery}>▶</button>
        </div>
        <select value={mode} onChange={(e) => chooseMode(e.target.value)}
          style={{ background: 'var(--bg-3)', border: '1px solid var(--line)', borderRadius: 6, padding: '3px 6px' }}>
          <option value="fit">自适应（铺满不裁切）</option>
          <option value="height">适应高度</option>
          <option value="width">适应宽度</option>
          <option value="orig">原始大小</option>
        </select>
        <button className="btn sm" onClick={() => setContinuous((c) => !c)}>{continuous ? '单页模式' : '连续模式'}</button>
        <button className="btn sm" onClick={reloadCurrent} title="重新加载当前页">⟳ 刷新</button>
        <button className="btn sm" onClick={() => setShowSidebar((s) => !s)}>{showSidebar ? '隐藏缩略图' : '显示缩略图'}</button>
        <button className="btn sm" onClick={saveCurrent} disabled={saving || !curOk} title="把当前页另存为">{saving ? '保存中…' : '保存'}</button>
        <button className="btn sm" onClick={toggleFullscreen}>全屏</button>
        <button className="btn sm" onClick={() => setShowBar(false)}>隐藏工具栏</button>
      </div>
      )}

      <div className="stage" ref={stageRef} onClick={(e) => {
        const rect = (e.target as HTMLElement).getBoundingClientRect();
        const x = e.clientX - rect.left;
        if (x < rect.width * 0.3) step(-1); else if (x > rect.width * 0.7) step(1);
      }}>
        {!showBar && (
          <button className="btn sm"
            style={{ position: 'absolute', top: 8, right: 8, zIndex: 20, opacity: .85 }}
            onClick={(e2) => { e2.stopPropagation(); setShowBar(true); }}>显示工具栏</button>
        )}
        {!continuous && (
          <>
            {imgErr
              ? <div className="stage-state err" onClick={reloadCurrent} title="点击重新加载">
                  <div className="ss-icon">⚠</div>
                  <div>{imgErr}</div>
                  <div className="ss-hint">点击此处重试</div>
                </div>
              : imgSrc
                ? <img key={idx} data-idx={idx} src={imgSrc} draggable={false}
                    onLoad={() => setImgLoading(false)}
                    onError={() => {
                      // 第一次失败自动重试（多半是缓存键失效），第二次才报错
                      if (retryCount < 1) {
                        setRetryCount((c) => c + 1);
                        setTimeout(() => reloadCurrent(), 700);
                      } else {
                        setImgErr('图片加载失败');
                      }
                    }} />
                : <div className="stage-state"><RingProgress pct={dlPct} /></div>}
            {!imgErr && imgSrc && imgLoading && (
              <div className="stage-loading"><RingProgress pct={dlPct} /></div>
            )}
          </>
        )}
        {continuous && loadedContinuous.map((i) => {
          const pg = pages[i];
          return (
            <div key={i} style={{ marginBottom: 8, textAlign: 'center' }}>
              <img src={api.img('')} style={{ display: 'none' }} />
              <ContinuousImage p={pg} gid={gid} index={i} api={api} />
            </div>
          );
        })}
        {showBar && <div className="hint">← → 翻页 · F 全屏 · W 切换缩放 · Ctrl+C 复制图片 · Esc 返回</div>}
      </div>
      </div>
    </div>
  );
}

function ContinuousImage({ p, gid, index, api }: any) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    let alive = true;
    (async () => {
      const r = await api.image(p.pageToken, gid, p.index || index + 1);
      if (!alive || !r.ok) return;
      const d = r.data;
      setUrl(d.local ? api.imgKey(d.key, d.ext, gid) : api.img(d.src, gid));
    })();
    return () => { alive = false; };
  }, [p.pageToken]);
  return url ? <img src={url} loading="lazy" style={{ maxWidth: '100%', margin: '0 auto' }} /> : <div style={{ height: 200 }} />;
}


/** 环形进度：total 未知时转圈，已知时按百分比闭合 */
function RingProgress({ pct }: { pct: number | null }) {
  const R = 20, C = 2 * Math.PI * R;
  return (
    <div className="ring-wrap">
      <svg width="58" height="58" viewBox="0 0 58 58">
        <circle cx="29" cy="29" r={R} fill="none" stroke="rgba(255,255,255,.13)" strokeWidth="4" />
        {pct === null ? (
          <circle cx="29" cy="29" r={R} fill="none" stroke="var(--accent)" strokeWidth="4"
            strokeDasharray={C * 0.28} strokeLinecap="round" className="ring-spin" />
        ) : (
          <circle cx="29" cy="29" r={R} fill="none" stroke="var(--accent)" strokeWidth="4"
            strokeDasharray={C} strokeDashoffset={C * (1 - pct / 100)}
            transform="rotate(-90 29 29)" strokeLinecap="round" style={{ transition: 'stroke-dashoffset .18s linear' }} />
        )}
      </svg>
      <div className="ring-label">{pct === null ? '加载中' : Math.round(pct) + '%'}</div>
    </div>
  );
}
