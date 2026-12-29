// happy-dom eagerly creates Animation.finished and rejects it on cancel even
// when nobody reads it. Keep Motion on its JS animation path in this DOM.
if (typeof window !== 'undefined' && 'happyDOM' in window) {
  Reflect.deleteProperty(Element.prototype, 'animate');
}
