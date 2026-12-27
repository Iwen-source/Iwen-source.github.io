(() => {
  'use strict';

  const input = document.getElementById('local-search-input');
  const results = document.getElementById('local-search-result');
  const button = document.querySelector('.search-btn');
  if (!input || !results || !input.dataset.index) return;

  let posts = [];
  let failed = false;
  const base = new URL('.', new URL(input.dataset.index, location.href));

  function render() {
    const tokens = input.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    results.replaceChildren();
    if (!tokens.length) return;
    if (failed) {
      results.textContent = '搜索索引加载失败，请刷新页面后重试。';
      return;
    }

    const list = document.createElement('ul');
    list.className = 'search-result-list';
    for (const post of posts) {
      const title = String(post.title || '').toLowerCase();
      const content = String(post.content || '').toLowerCase();
      if (!tokens.every((token) => title.includes(token) || content.includes(token))) continue;

      const item = document.createElement('li');
      const link = document.createElement('a');
      link.className = 'search-result-title';
      link.href = new URL(String(post.path || '').replace(/^\//, ''), base);
      link.textContent = post.title;

      const snippet = document.createElement('p');
      snippet.className = 'search-result';
      const match = Math.max(0, content.indexOf(tokens[0]));
      const start = Math.max(0, match - 20);
      const end = Math.min(String(post.content || '').length, start + 100);
      if (start > 0) snippet.append('…');
      const sample = String(post.content || '').slice(start, end);
      const offset = sample.toLowerCase().indexOf(tokens[0]);
      if (offset >= 0) {
        const mark = document.createElement('em');
        mark.className = 'search-keyword';
        mark.textContent = sample.slice(offset, offset + tokens[0].length);
        snippet.append(sample.slice(0, offset), mark, sample.slice(offset + tokens[0].length));
      } else {
        snippet.append(sample);
      }
      if (end < String(post.content || '').length) snippet.append('…');
      item.append(link, snippet);
      list.append(item);
    }

    if (list.childElementCount) results.append(list);
    else if (posts.length) results.textContent = '暂无匹配文章。';
  }

  const initial = new URLSearchParams(window.location.search).get('q');
  if (initial) input.value = initial;

  input.addEventListener('input', render);
  button?.addEventListener('click', () => {
    if (input.value.trim()) render();
    input.focus();
  });
  fetch(input.dataset.index).then((response) => {
    if (!response.ok) throw new Error('搜索索引不可用');
    return response.json();
  }).then((index) => {
    posts = index;
    render();
  }).catch(() => {
    failed = true;
    render();
  });
})();
