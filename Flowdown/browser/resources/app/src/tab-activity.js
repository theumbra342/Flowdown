'use strict';
// Keep each loading indicator alive across payload updates; no timers per animation frame.
(() => {
  const states = new WeakMap();
  function paintIcon(badge, tab) {
    badge.className = 'tab-badge';
    badge.removeAttribute('aria-label');
    if (tab.private && tab.home) {
      badge.textContent = '◒';
      badge.classList.add('private-badge');
    } else if ((tab.favicon && !tab.home) || tab.home || tab.internal) {
      const image = document.createElement('img');
      image.src = tab.home || tab.internal ? 'app-logo.png' : tab.favicon;
      image.alt = '';
      image.draggable = false;
      image.onerror = () => {
        badge.textContent = '◉';
      };
      badge.replaceChildren(image);
    } else {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('class', 'chrome-icon');
      svg.innerHTML = '<use href="#i-globe"></use>';
      badge.replaceChildren(svg);
    }
  }
  function liquid(badge) {
    badge.className = 'tab-badge loading';
    badge.setAttribute('aria-label', 'Sayfa yükleniyor');
    const shell = document.createElement('span');
    shell.className = 'tab-liquid';
    shell.setAttribute('aria-hidden', 'true');
    shell.innerHTML =
      '<span class="tab-liquid-level"><span class="tab-liquid-water"></span>' +
      '<span class="tab-liquid-bubble"></span><span class="tab-liquid-bubble"></span>' +
      '<span class="tab-liquid-bubble"></span></span>';
    badge.replaceChildren(shell);
  }
  function finish(badge, title, state) {
    const animate = state.animate;
    const reveal = () => {
      if (states.get(badge) !== state) return;
      state.settling = false;
      paintIcon(badge, state.tab);
      if (!state.animate) return;
      const options = { duration: 850, easing: 'ease-out' };
      const titleAnimation = title.animate(
        [
          { color: 'var(--tab-loaded-flash, #39bfff)', textShadow: '0 0 8px var(--tab-loaded-glow, #159fff99)' },
          { color: 'var(--tab-loaded-flash, #39bfff)', textShadow: '0 0 5px var(--tab-loaded-fade, #159fff55)', offset: 0.2 },
          { color: 'var(--tab-loaded-rest, var(--chrome-text))', textShadow: '0 0 0px transparent' },
        ],
        options,
      );
      titleAnimation.id = 'tab-loaded-title';
      const iconAnimation = badge.animate(
        [
          {
            filter:
              'var(--tab-loaded-filter, brightness(0) saturate(100%) invert(66%) sepia(73%) saturate(1300%) hue-rotate(165deg))',
            opacity: 1,
          },
          { filter: 'none', opacity: 1 },
        ],
        options,
      );
      iconAnimation.id = 'tab-loaded-icon';
    };
    if (state.mode === 'loading' && animate) {
      state.settling = true;
      badge.querySelector('.tab-liquid')?.classList.add('complete');
      state.timer = setTimeout(reveal, 140);
    } else reveal();
  }
  function update(badge, title, tab, animate) {
    let state = states.get(badge);
    const previous = state;
    const mode = tab.loading && !tab.home && !tab.internal ? 'loading' : 'icon';
    const sequence = tab.loadCompleted || 0;
    const iconKey = JSON.stringify([tab.favicon, tab.home, tab.internal, tab.private]);
    if (!state) {
      state = { mode: '', sequence, iconKey: '', tab, animate, timer: null, settling: false };
      states.set(badge, state);
    }
    const completed = previous && sequence !== state.sequence;
    state.pendingCompleted = !!(state.pendingCompleted || completed);
    if (tab.home || tab.internal) state.pendingCompleted = false;
    state.tab = tab;
    state.animate = animate;
    if (mode === 'loading') {
      if (state.mode !== 'loading' || state.settling) {
        clearTimeout(state.timer);
        state.settling = false;
        for (const element of [badge, title])
          for (const animation of element.getAnimations()) animation.cancel();
        liquid(badge);
      }
    } else if (state.pendingCompleted) {
      state.pendingCompleted = false;
      clearTimeout(state.timer);
      for (const element of [badge, title])
        for (const animation of element.getAnimations()) animation.cancel();
      finish(badge, title, state);
    } else if (!state.settling && (state.mode !== 'icon' || state.iconKey !== iconKey)) {
      paintIcon(badge, tab);
    }
    state.mode = mode;
    state.sequence = sequence;
    state.iconKey = iconKey;
    badge.classList.toggle('motion-disabled', !animate);
  }
  window.tabActivity = { update };
})();
