const paths = {
  overview: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  plans: 'M9 5h12M9 12h12M9 19h12M2 5l1 1 2-2M2 12l1 1 2-2M2 19l1 1 2-2',
  analytics: 'M4 20v-6m8 6V4m8 16V9',
  settings: 'M3 7h3m5 0h10M3 17h10m5 0h3M11 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0M18 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0',
  plus: 'M12 5v14M5 12h14',
};

function icon(name) {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
}

const views = { overview: 'Обзор', plans: 'Планы', analytics: 'Аналитика', settings: 'Настройки' };
export const masthead = `
  <div class="sky" aria-hidden="true"></div>
  <div class="stars" aria-hidden="true"></div>
  <header class="top shell">
    <h1>
      <svg viewBox="0 0 40 40" aria-hidden="true">
        <defs><linearGradient id="lunar" x2="1" y2="1">
          <stop stop-color="#fcf5ff"/><stop offset=".55" stop-color="#b39bff"/><stop offset="1" stop-color="#7359f9"/>
        </linearGradient></defs>
        <circle cx="20" cy="20" r="13" fill="url(#lunar)"/>
        <ellipse cx="20" cy="20" rx="20" ry="6" transform="rotate(-32 20 20)" fill="none" stroke="#151333" stroke-width="3"/>
        <ellipse cx="20" cy="20" rx="20" ry="6" transform="rotate(-32 20 20)" fill="none" stroke="#dddeff" stroke-width="1.6"/>
        <circle cx="32" cy="6" r="2" fill="white"/>
      </svg>Трекер планов
    </h1>
    <nav class="nav" aria-label="Разделы">
      ${Object.entries(views).map(([name, label]) =>
        `<button data-view="${name}" aria-current="${name === 'overview' ? 'page' : 'false'}">${icon(name)}${label}</button>`
      ).join('')}
    </nav>
    <button class="primary" id="newPlan" aria-label="Новый план">${icon('plus')}<span>Новый план</span></button>
  </header>`;

export const particles = String.raw`
(() => {
  const sky = document.querySelector('.stars');
  const starCount = 44;
  for (let i = 0; i < starCount; i++) {
    const star = document.createElement('i');
    star.style.left = Math.random() * 100 + '%';
    star.style.top = Math.random() * 100 + '%';
    star.style.animationDelay = -Math.random() * 16 + 's';
    sky.append(star);
  }
})();`;
