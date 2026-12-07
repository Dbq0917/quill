import Inline from '../../blots/inline.js';

export const ANNOTATION_FORMAT = 'annotation';
export const ANNOTATION_CLASS = 'ql-annotation';
export const ANNOTATION_DATA_ID = 'data-annotation-id';
export const ANNOTATION_STYLE_ID = 'ql-annotation-styles';

/**
 * Inline blot backing an annotation highlight. Because it is a real Parchment
 * format, inserting/deleting text anywhere (including two lines before the
 * annotated block) moves the mark with the text instead of leaving a stale
 * pixel/range position.
 */
class AnnotationMark extends Inline {
  static blotName = ANNOTATION_FORMAT;
  static tagName = 'SPAN';

  static create(value: unknown): HTMLElement {
    const node = super.create(value) as HTMLElement;
    const id = typeof value === 'string' ? value : '';
    node.classList.add(ANNOTATION_CLASS);
    node.setAttribute(ANNOTATION_DATA_ID, id);
    node.setAttribute('data-annotation', 'true');
    return node;
  }

  static formats(domNode: HTMLElement): string | undefined {
    return domNode.getAttribute(ANNOTATION_DATA_ID) || undefined;
  }

  format(name: string, value: unknown): void {
    if (name !== ANNOTATION_FORMAT) {
      super.format(name, value);
      return;
    }
    if (!value) {
      super.format(name, value);
      return;
    }
    const id = String(value);
    this.domNode.setAttribute(ANNOTATION_DATA_ID, id);
    this.domNode.classList.add(ANNOTATION_CLASS);
  }
}

export const ANNOTATION_STYLES = `
.${ANNOTATION_CLASS} {
  background-color: rgba(255, 213, 79, 0.45);
  border-bottom: 2px solid #f0b400;
  border-radius: 2px;
  cursor: pointer;
  padding: 0 1px;
}
.${ANNOTATION_CLASS}.ql-annotation--orphaned {
  background-color: rgba(244, 67, 54, 0.18);
  border-bottom-color: #e53935;
}
.ql-annotation-index { list-style: none; margin: 0; padding: 0; }
.ql-annotation-index__item {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 8px;
  border-bottom: 1px solid #eaeaea;
  font-size: 13px;
  line-height: 1.5;
}
.ql-annotation-index__item[data-active="true"] { background: #fff8e1; }
.ql-annotation-index__quote {
  font-weight: 600;
  color: #5d4037;
  background: none;
  border: 0;
  padding: 0;
  text-align: left;
  cursor: pointer;
  max-width: 100%;
}
.ql-annotation-index__note { flex: 1; color: #333; white-space: pre-wrap; word-break: break-word; }
.ql-annotation-index__delete {
  border: 0; background: transparent; color: #999; cursor: pointer; font-size: 16px; line-height: 1;
}
.ql-annotation-index__delete:hover { color: #e53935; }
.ql-annotation-index__empty { color: #999; font-size: 13px; padding: 8px 0; }
`;

let stylesInjected = false;

export function injectAnnotationStyles(): void {
  if (stylesInjected || typeof document === 'undefined') return;
  if (document.getElementById(ANNOTATION_STYLE_ID)) {
    stylesInjected = true;
    return;
  }
  const style = document.createElement('style');
  style.id = ANNOTATION_STYLE_ID;
  style.textContent = ANNOTATION_STYLES;
  document.head.appendChild(style);
  stylesInjected = true;
}

export default AnnotationMark;
