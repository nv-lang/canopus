import { h } from './dom.js';

/** Shared form and dialog primitives. Business actions stay with their callers. */
export function uiActions(doc, ...buttons) {
  return h(doc, 'footer', { class: 'actions' }, ...buttons);
}

export function uiFieldWithAction(doc, input, action, options) {
  const { caption, description, message } = uiField(doc, input, options);
  const wrapped = caption && !options.id;
  const field = wrapped && !description && !message ? caption
    : h(doc, 'div', { class: 'field ui-field' }, caption, wrapped ? null : input, description, message);
  return h(doc, 'div', { class: 'ui-field-with-action' }, field, action);
}

export function uiField(doc, control, { label, required = false, hint = '', error = '', id = '', nameOnly = false, stacked = false }) {
  const hintId = hint && id ? `${id}-hint` : null;
  const errorId = error && id ? `${id}-error` : null;
  const description = hint ? h(doc, 'div', { class: 'muted', id: hintId, text: hint }) : null;
  const message = error ? h(doc, 'p', { class: 'field-error', id: errorId, text: error }) : null;
  if (message) message.hidden = true;
  if (required) {
    control.setAttribute('required', '');
    control.setAttribute('aria-required', 'true');
  }
  if (id && (label || stacked)) control.setAttribute('id', id);
  if (hintId) control.setAttribute('aria-describedby', hintId);
  if (nameOnly) control.setAttribute('aria-label', label);
  const title = label && !nameOnly ? h(doc, id && !stacked ? 'strong' : 'span', {}, label,
    required ? h(doc, 'span', { class: 'ui-required', 'aria-hidden': 'true', text: '*' }) : null) : null;
  const caption = !title ? null : id
    ? h(doc, 'label', { for: id }, title)
    : h(doc, 'label', { class: 'field ui-field' }, title, control);
  function setInvalid(invalid) {
    control.setAttribute('aria-invalid', String(invalid));
    if (message) {
      message.hidden = !invalid;
      control.setAttribute('aria-describedby', [hintId, invalid && errorId].filter(Boolean).join(' '));
      control.setCustomValidity?.(invalid ? error : '');
    }
  }
  const stack = stacked ? h(doc, 'div', { class: 'ui-field-stack' }, caption, id || !caption ? control : null, description, message) : null;
  return { caption, description, message, setInvalid, stack };
}

export function uiFieldGroup(doc, { columns = false, legend = '', className = '' } = {}, ...children) {
  return h(doc, legend ? 'fieldset' : 'div', {
    class: `ui-field-group${columns ? ' ui-field-group-pair' : ''}${legend ? ' ui-fieldset' : ''}${className ? ' ' + className : ''}`,
  }, legend ? h(doc, 'legend', { text: legend }) : null, ...children);
}

export function uiRow(doc, attributes, info, controls) {
  const { class: extraClass, ...props } = attributes;
  return h(doc, 'div', { ...props, class: extraClass ? `ui-row ${extraClass}` : 'ui-row' },
    h(doc, 'div', { class: 'ui-row-info' }, ...info),
    h(doc, 'div', { class: 'ui-row-controls' }, ...controls));
}

export function uiSection(doc, label, children, { className = '', accessibleName, intro, contentClass = '', framed = true, heading = 'h5' } = {}) {
  return h(doc, 'section', { class: className ? `ui-section ${className}` : 'ui-section', 'aria-label': accessibleName },
    label ? h(doc, heading, { class: 'ui-section-heading', text: label }) : null,
    intro,
    ...(framed ? [h(doc, 'div', { class: contentClass ? `ui-section-body ${contentClass}` : 'ui-section-body' }, ...children)] : children));
}



// Native checkbox supplies keyboard interaction and state announcement.
export function uiSwitch(doc, { label, checked, disabled, stateText, onChange }) {
  const input = h(doc, 'input', { type: 'checkbox', role: 'switch', class: 'ui-switch-control',
    'aria-label': label, checked, disabled });
  input.addEventListener('change', () => onChange(input));
  return h(doc, 'label', { class: 'ui-switch' }, input, h(doc, 'span', { text: stateText }));
}
