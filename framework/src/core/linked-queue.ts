export interface LinkedNode<T> {
  previous: T | undefined;
  next: T | undefined;
}

export interface LinkedQueue<T> {
  first: T | undefined;
  last: T | undefined;
  size: number;
}

export function emptyLinkedQueue<T>(): LinkedQueue<T> {
  return { first: undefined, last: undefined, size: 0 };
}

export function pushLinked<T extends LinkedNode<T>>(
  queue: LinkedQueue<T>,
  node: T,
  toFront = false,
): void {
  if (toFront) {
    node.previous = undefined;
    node.next = queue.first;
    if (queue.first) queue.first.previous = node;
    else queue.last = node;
    queue.first = node;
  } else {
    node.next = undefined;
    node.previous = queue.last;
    if (queue.last) queue.last.next = node;
    else queue.first = node;
    queue.last = node;
  }
  queue.size++;
}

export function unlinkLinked<T extends LinkedNode<T>>(queue: LinkedQueue<T>, node: T): void {
  if (node.previous) node.previous.next = node.next;
  else queue.first = node.next;
  if (node.next) node.next.previous = node.previous;
  else queue.last = node.previous;
  node.previous = undefined;
  node.next = undefined;
  queue.size--;
}
