(() => {
  'use strict';

  const main = document.getElementById('main');
  const layout = main?.closest('.l_body');
  if (!layout) return;

  const drawer = layout.querySelector('.l_left');
  const menuButton = layout.querySelector('.leftbar-toggle');
  if (drawer && menuButton) {
    drawer.id = 'logdeck-navigation';
    menuButton.setAttribute('aria-label', '站点导航');
    menuButton.setAttribute('aria-controls', drawer.id);

    const syncExpanded = () => {
      const expanded = layout.hasAttribute('leftbar');
      menuButton.setAttribute('aria-expanded', String(expanded));
      if (expanded && document.activeElement === menuButton) {
        drawer.querySelector('.logo-wrap a')?.focus();
      }
    };
    new MutationObserver(syncExpanded).observe(layout, { attributeFilter: ['leftbar'] });
    syncExpanded();

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && layout.hasAttribute('leftbar')) {
        layout.removeAttribute('leftbar');
        menuButton.focus();
      }
    });
  }

  const artRoot = '/images/logdeck/';
  const covers = new Map([
    ['/2026/12/06/2026-12-06-开发日志｜DSH代理行为分析师-v0.4到v0.5.12-五端适配与37条欠账/', 'dsh-traces.webp'],
    ['/2026/11/30/2026-11-30-开发日志｜DSH代理行为分析师-从会话日志到带锚点的诊断报告/', 'dsh-traces.webp'],
    ['/2026/09/30/2026-09-30-万象智枢｜全栈排障与豆芽智能助手/', 'myrihub-console.webp']
  ].map(([path, cover]) => [encodeURI(path), cover]));

  function createArt(file, width, height, loading = 'lazy') {
    const image = document.createElement('img');
    image.src = artRoot + file;
    image.alt = '';
    image.width = width;
    image.height = height;
    image.loading = loading;
    image.decoding = 'async';
    return image;
  }

  function canonicalPath(path) {
    return path.replace(/\/index\.html$/, '/');
  }

  const path = canonicalPath(location.pathname);
  if (path === '/') {
    const menu = main.querySelector('.navbar.top');
    if (menu) {
      const hero = document.createElement('section');
      const title = document.createElement('h1');
      title.textContent = document.querySelector('meta[property="og:site_name"]')?.content || document.title;
      const copy = document.createElement('div');
      copy.append(title);

      const subtitle = document.querySelector('.l_left .logo-wrap .title .sub')?.textContent.trim();
      if (subtitle) {
        const description = document.createElement('p');
        description.textContent = subtitle;
        copy.append(description);
      }

      const heroArt = createArt('processor.webp', 1600, 800, 'eager');
      heroArt.fetchPriority = 'high';
      hero.className = 'logdeck-hero';
      hero.append(heroArt, copy);
      menu.before(hero);
    }
  }

  for (const card of main.querySelectorAll('.post-list.post > .post-card-wrap > .post-card')) {
    const cover = covers.get(canonicalPath(card.pathname));
    if (!cover) continue;

    card.parentElement.classList.add('logdeck-feature');
    if (card.parentElement === card.parentElement.parentElement.firstElementChild) {
      card.parentElement.classList.add('logdeck-lead');
    }
    card.prepend(createArt(cover, 1200, 675));
  }

  const article = main.querySelector('article.md-text.content');
  if (!article || layout.getAttribute('layout') !== 'post') return;

  const cover = covers.get(path);
  if (cover) {
    const image = createArt(cover, 1200, 675, 'eager');
    image.className = 'logdeck-article-cover';
    article.before(image);
  }

  const progress = document.createElement('div');
  progress.className = 'logdeck-reading-progress';
  progress.setAttribute('aria-hidden', 'true');
  document.body.append(progress);

  const updateProgress = () => {
    const page = document.scrollingElement;
    const height = page.scrollHeight - page.clientHeight;
    const ratio = height > 0 ? Math.min(1, Math.max(0, page.scrollTop / height)) : 0;
    progress.style.transform = 'scaleX(' + ratio + ')';
  };

  const resize = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      if (target !== document.body) {
        if (target.scrollWidth > target.clientWidth + 1) {
          target.tabIndex = 0;
        } else {
          target.removeAttribute('tabindex');
        }
      }
    }
    updateProgress();
  });

  resize.observe(document.body);
  for (const region of article.querySelectorAll('.md-table-scroll, .highlight > table, pre:has(> code)')) {
    resize.observe(region);
  }
  window.addEventListener('scroll', updateProgress, { passive: true });
  updateProgress();
})();

