import { renderSignature, signatureForms } from '../file/signature.ts';
import type { SeatIdentity } from './config.ts';

const PLACEHOLDER = /\{(display|role|model|version|effort)\}/g;

/** The signature line a seat writes, from the project's template. */
export function render(template: string, seat: SeatIdentity): string {
  return renderSignature(template, seat).trimEnd();
}

/** Every accepted signature line. */
export function renderings(template: string, ledger: readonly SeatIdentity[]): Set<string> {
  return new Set(ledger.flatMap((seat) => {
    const forms = signatureForms(template, seat);
    return [forms.current, ...forms.historical].map(line => line.trimEnd());
  }));
}

/**
 * Matches a line that has the template's fixed words around any values: a
 * signature by its form, whether or not a seat ever had those values.
 */
export function shape(template: string): RegExp {
  const templates = [template];
  if (template.includes('{effort}')) templates.push(renderSignature(template, {
    display: '{display}', model: '{model}', version: '{version}', role: '{role}',
  }));
  const alternatives = templates.map(pattern => {
    const literals = pattern.trimEnd().split(PLACEHOLDER).filter((_, index) => index % 2 === 0);
    return literals.map(literal => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(.+?)');
  });
  return new RegExp(`^(?:${alternatives.join('|')})$`);
}
