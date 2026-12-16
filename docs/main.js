(() => {
  const header = document.getElementById('site-header');
  const onScroll = () => {
    if (!header) return;
    header.classList.toggle('scrolled', window.scrollY > 10);
  };
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  // Reveal on scroll
  const revealItems = Array.from(document.querySelectorAll('.reveal'));
  const bars = Array.from(document.querySelectorAll('.bar-fill[data-width]'));

  const show = (el) => el.classList.add('visible');

  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        show(entry.target);
        io.unobserve(entry.target);
      }
    }, { threshold: 0.12, rootMargin: '0px 0px -40px 0px' });

    revealItems.forEach((el) => io.observe(el));

    const barObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const el = entry.target;
        const width = el.getAttribute('data-width');
        if (width) el.style.width = width + '%';
        barObserver.unobserve(el);
      }
    }, { threshold: 0.35 });

    bars.forEach((bar) => barObserver.observe(bar));
  } else {
    revealItems.forEach(show);
    bars.forEach((bar) => {
      const width = bar.getAttribute('data-width');
      if (width) bar.style.width = width + '%';
    });
  }

  // Copy buttons
  const copyButtons = Array.from(document.querySelectorAll('[data-copy]'));
  for (const btn of copyButtons) {
    btn.addEventListener('click', async () => {
      const text = btn.getAttribute('data-copy') || '';
      try {
        await navigator.clipboard.writeText(text);
        const original = btn.textContent;
        btn.textContent = 'Copied';
        btn.classList.add('copied');
        window.setTimeout(() => {
          btn.textContent = original;
          btn.classList.remove('copied');
        }, 1600);
      } catch (_) {
        const original = btn.textContent;
        btn.textContent = 'Copy failed';
        window.setTimeout(() => { btn.textContent = original; }, 1600);
      }
    });
  }

  // Smooth anchor focus for accessibility
  document.querySelectorAll('a[href^="#"]').forEach((a) => {
    a.addEventListener('click', (e) => {
      const id = a.getAttribute('href');
      if (!id || id === '#') return;
      const target = document.querySelector(id);
      if (!target) return;
      // Let native smooth scroll happen; set tabindex for focus.
      if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
    });
  });
})();
