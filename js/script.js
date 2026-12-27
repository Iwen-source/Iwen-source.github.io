(() => {
  'use strict';

  const nav = document.querySelector('.nav');
  const button = nav?.querySelector('.nav-list button');
  if (!nav || !button) return;
  const links = document.getElementById('site-navigation');
  const bars = button.querySelectorAll('span');
  const top = document.getElementById('gotop');

  function showMenu(open) {
    button.setAttribute('aria-expanded', String(open));
    bars[0].classList.toggle('spa1', open);
    bars[1].style.display = open ? 'none' : 'block';
    bars[2].classList.toggle('spa3', open);
    links.inert = !open && window.innerWidth < 900;
    nav.style.height = open ? (90 + links.offsetHeight) + 'px' : '60px';
  }

  button.addEventListener('click', () => showMenu(button.getAttribute('aria-expanded') !== 'true'));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && button.getAttribute('aria-expanded') === 'true') {
      showMenu(false);
      button.focus();
    }
  });
  window.matchMedia('(min-width: 900px)').addEventListener('change', () => showMenu(false));
  showMenu(false);

  function updateScroll() {
    nav.classList.toggle('scroll', window.scrollY > 0);
    if (top) top.style.display = window.scrollY > 20 ? 'block' : 'none';
  }

  window.addEventListener('scroll', updateScroll, { passive: true });
  updateScroll();
})();
