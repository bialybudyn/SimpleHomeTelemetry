import { Directive, signal } from '@angular/core';

/**
 * Długi opis pomocniczy zwinięty do jednej linii; dotknięcie lub Enter rozwija pełny tekst.
 * Panel zostaje krótki na telefonie, a wyjaśnienia są pod ręką.
 */
@Directive({
  selector: '[appHint]',
  host: {
    class: 'hint-clamp',
    '[class.hint-open]': 'open()',
    '[attr.title]': "open() ? null : 'Dotknij, aby rozwinąć opis'",
    '[attr.aria-expanded]': 'open()',
    tabindex: '0',
    '(click)': 'toggle($event)',
    '(keydown.enter)': 'toggle($event)',
  },
})
export class Hint {
  readonly open = signal(false);

  toggle(ev: Event): void {
    // Linki i przyciski w opisie działają normalnie
    const t = ev.target as HTMLElement | null;
    if (t?.closest('a,button,input,select,code')) return;
    // Opis w etykiecie pola wyboru: rozwinięcie nie przełącza pola
    if (t?.closest('label')) ev.preventDefault();
    this.open.update((v) => !v);
  }
}
