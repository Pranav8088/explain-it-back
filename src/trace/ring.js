// A bounded FIFO. When full, the OLDEST item is dropped (and counted): a slow consumer can never grow memory,
// and the newest evidence is what survives.
export class Ring {
  #items;
  #head = 0;
  #size = 0;
  dropped = 0;
  constructor(capacity) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError('capacity must be a positive integer');
    this.capacity = capacity;
    this.#items = new Array(capacity);
  }
  get size() { return this.#size; }
  push(x) {
    if (this.#size === this.capacity) {
      this.#items[this.#head] = x;
      this.#head = (this.#head + 1) % this.capacity;
      this.dropped++;
      return false;
    }
    this.#items[(this.#head + this.#size) % this.capacity] = x;
    this.#size++;
    return true;
  }
  /** Removes and returns up to n items, oldest first. */
  take(n = this.#size) {
    const out = [];
    for (let i = 0; i < n && this.#size > 0; i++) {
      out.push(this.#items[this.#head]);
      this.#items[this.#head] = undefined;
      this.#head = (this.#head + 1) % this.capacity;
      this.#size--;
    }
    return out;
  }
  /** Puts items back at the FRONT (a failed flush), keeping order; anything that no longer fits is dropped as oldest. */
  unshiftAll(items) {
    const keep = items.slice(Math.max(0, items.length - (this.capacity - this.#size)));
    this.dropped += items.length - keep.length;
    for (let i = keep.length - 1; i >= 0; i--) {
      this.#head = (this.#head - 1 + this.capacity) % this.capacity;
      this.#items[this.#head] = keep[i];
      this.#size++;
    }
  }
}
