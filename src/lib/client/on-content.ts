/**
 * Run a component's wiring now, and again whenever more of the page
 * arrives later (the front page adds its sections as you scroll and then
 * dispatches `content:added`). The wiring must skip what it has already
 * done, by marking each element it sets up.
 */
export const CONTENT_ADDED = 'content:added';

export function onContent(wire: () => void): void {
  wire();
  document.addEventListener(CONTENT_ADDED, wire);
}

/**
 * Add HTML fetched for the page at the end of a container, with its
 * scripts run (scripts parsed from a string never run on their own; each
 * component's module runs once however often it arrives, and its wiring
 * catches the rest through onContent), then tell the page it has more.
 */
export function addContent(container: HTMLElement, html: string): void {
  const template = document.createElement('template');
  template.innerHTML = html;
  const scripts = [...template.content.querySelectorAll('script')];
  for (const old of scripts) {
    const fresh = document.createElement('script');
    for (const { name, value } of old.attributes) fresh.setAttribute(name, value);
    fresh.textContent = old.textContent;
    old.replaceWith(fresh);
  }
  container.appendChild(template.content);
  document.dispatchEvent(new CustomEvent(CONTENT_ADDED));
}
