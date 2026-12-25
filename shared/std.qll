// Quinix Standard Library - shared components
// Requires std::console::print to be provided by context (lib, bare, kernel)
namespace std {
  // Slice type - structurally equivalent to the built-in T[] type.
  type slice<T> = struct {
    pointer: * T;
    length: byte;
    capacity: byte;
  };

  namespace math {
    function max(i: byte, j: byte): byte {
      return i > j ? i : j;
    }
    function min(i: byte, j: byte): byte {
      return i < j ? i : j;
    }
  }

  // Intrusive lists.
  namespace ilist {
    function add<T>(ilist: *T, el: T): bool {
      if (!ilist) {
        return false;
      }

      var head = *ilist;
      if (!head) {
        *ilist = el;
        return true;
      }

      while (head->next) {
        head = head->next;
      }
      head->next = el;
      return true;
    }

    function remove<T>(ilist: *T, el: T): void {
      if (!ilist || !*ilist) {
        return;
      }

      // If removing the head
      if (*ilist == el) {
        *ilist = (*ilist)->next;
        return;
      }

      // Otherwise traverse to find the element
      var prev = *ilist;
      while (prev->next) {
        if (prev->next == el) {
          prev->next = el->next;
          return;
        }
        prev = prev->next;
      }
    }

    function next<T>(ilist: T, el: T): T {
      var p = ilist;
      while (p) {
        if (p == el) {
          return p->next || ilist;
        }
        p = p->next;
      }
      return null;
    }

    function foreach<T>(ilist: T, fn: (T) => void): void {
      while (ilist) {
        fn(ilist);
        ilist = ilist->next;
      }
    }

    function length<T>(ilist: T): byte {
      var i = 0;
      for (var p = ilist; !!p; p = p->next) {
        i = i + 1;
      }
      return i;
    }
  }

  // Auto-resizing vectors.
  type vector<T> = T[];
  namespace vector {
    // Returns false, leaving `vec` unchanged, if allocation fails.
    function _increase_capacity<T>(vec: * vector<T>): bool {
      var n = 2 * cap *vec;
      if (n == 0) {
        n = 4;
      }
      var v: T[] = new T[n];
      if (cap v < n) {
        return false;
      }
      len v = len *vec;
      for (var i = 0; i < len v; i = i + 1) {
        v[i] = (*vec)[i];
      }
      delete *vec;
      *vec = v;
      return true;
    }

    function create<T>(n: byte): vector<T> {
      var v: T[] = new T[n];
      len v = 0;
      return v;
    }

    function destroy<T>(vec: vector<T>): void {
      delete vec;
    }

    function from_array<T>(arr: T[]): vector<T> {
      var v: vector<T> = *(new T[] = arr);
      return v;
    }

    // Returns false, leaving `vec` unchanged, if it can't grow.
    function add<T>(vec: * vector<T>, element: T): bool {
      if (len *vec == cap *vec) {
        if (!_increase_capacity(vec)) {
          return false;
        }
      }
      var i = len *vec;
      len *vec = i + 1;
      (*vec)[i] = element;
      return true;
    }

    function remove<T>(vec: * vector<T>, index: byte): void {
      var n = len *vec - 1;
      for (var i = index; i < n; i = i + 1) {
        (*vec)[i] = (*vec)[i + 1];
      }
      len *vec = n;
    }

    function remove_by<T, C>(vec: * vector<T>, fn: (T, C) => bool, context: C): void {
      var index = find_by(*vec, fn, context);
      if (index == -1) {
        return;
      }
      remove(vec, index);
    }

    function find<T>(vec: vector<T>, el: T): byte {
      for (var i = 0; i < len vec; i = i + 1) {
        if (el == vec[i]) {
          return i;
        }
      }
      return -1;
    }

    function find_by<T, C>(vec: vector<T>, fn: (T, C) => bool, context: C): byte {
      for (var i = 0; i < len vec; i = i + 1) {
        var el = vec[i];
        if (fn(el, context)) {
          return i;
        }
      }
      return -1;
    }

    function foreach<T>(vec: vector<T>, fn: (T) => void): void {
      for (var i = 0; i < len vec; i = i + 1) {
        fn(vec[i]);
      }
    }
  }

  namespace str {
    function from_string(s: string): string {
      var new_s: byte[] = new byte[len s];
      len new_s = std::copy(new_s, s);
      return <string>new_s;
    }

    function reverse(buffer: string): void {
      var length = len buffer;
      for (var i = 0; i < length / 2; i = i + 1) {
        var c = buffer[i];
        buffer[i] = buffer[length - 1 - i];
        buffer[length - 1 - i] = c;
      }
    }

    // Format `number` (unsigned) in `base` (2-36) into `buffer`. Returns
    // `buffer` sliced to the digits, or an empty slice if they don't fit or
    // the base is invalid.
    function ntoa(number: byte, buffer: string, base: byte): string {
      len buffer = cap buffer;
      if (base < 2 || base > 36) {
        len buffer = 0;
        return buffer;
      }

      var i = 0;
      while (true) {
        if (i >= len buffer) {
          len buffer = 0;
          return buffer;
        }
        var remainder = number % base;
        buffer[i] = remainder > 9 ?
          remainder - 10 + 97 :
          remainder + 48;
        i = i + 1;
        number = number / base;
        if (number == 0) {
          break;
        }
      }

      len buffer = i;
      reverse(buffer);
      return buffer;
    }

    // Format `number` (signed) in `base` into `buffer`; see `ntoa`.
    function itoa(number: int, buffer: string, base: byte): string {
      if (number >= 0) {
        return ntoa(<unsafe byte>number, buffer, base);
      }

      // Negate as unsigned so that the most negative int works.
      var magnitude: byte = 0 - <unsafe byte>number;
      len buffer = cap buffer;
      if (len buffer < 2) {
        len buffer = 0;
        return buffer;
      }
      var digits = ntoa(magnitude, buffer[1:len buffer], base);
      if (len digits == 0) {
        len buffer = 0;
        return buffer;
      }
      buffer[0] = 45;  // "-"
      len buffer = len digits + 1;
      return buffer;
    }

    function utoa(number: byte, buffer: string, base: byte): string {
      return ntoa(number, buffer, base);
    }

    function equal(a: string, b: string): bool {
      if (len a != len b) {
        return false;
      }
      for (var i = 0; i < len a; i = i + 1) {
        if (a[i] != b[i]) {
          return false;
        }
      }
      return true;
    }

    function index_of(haystack: string, needle: byte): byte {
      for (var i = 0; i < len haystack; i = i + 1) {
        if (haystack[i] == needle) {
          return i;
        }
      }
      return -1;
    }

    function starts_with(s: string, prefix: string): bool {
      if (len prefix > len s) {
        return false;
      }
      for (var i = 0; i < len prefix; i = i + 1) {
        if (s[i] != prefix[i]) {
          return false;
        }
      }
      return true;
    }

    function ends_with(s: string, suffix: string): bool {
      if (len suffix > len s) {
        return false;
      }
      var offset = len s - len suffix;
      for (var i = 0; i < len suffix; i = i + 1) {
        if (s[offset + i] != suffix[i]) {
          return false;
        }
      }
      return true;
    }

    // Returns a newly allocated string, or an empty one if allocation fails.
    function concat(a: string, b: string): string {
      var result: string = new byte[len a + len b];
      if (len result < len a + len b) {
        return result;
      }
      for (var i = 0; i < len a; i = i + 1) {
        result[i] = a[i];
      }
      for (var j = 0; j < len b; j = j + 1) {
        result[len a + j] = b[j];
      }
      return result;
    }

    function to_upper(s: string): void {
      for (var i = 0; i < len s; i = i + 1) {
        if (s[i] >= 97 && s[i] <= 122) {
          s[i] = s[i] - 32;
        }
      }
    }

    function to_lower(s: string): void {
      for (var i = 0; i < len s; i = i + 1) {
        if (s[i] >= 65 && s[i] <= 90) {
          s[i] = s[i] + 32;
        }
      }
    }
  }

  type fmt = struct {
    fmt_type: fmt::fmt_type;
    n: byte;
    i: int;
    base: byte;
    s: string;
    p: * byte;
  };

  namespace fmt {
    type fmt_type = byte;
    namespace fmt_type {
      .constant global S: fmt_type = 1;
      .constant global U: fmt_type = 2;
      .constant global I: fmt_type = 3;
      .constant global P: fmt_type = 4;
    }

    .constant global nl: fmt = fs("\n");

    function fs(s: string): fmt {
      return fmt {
        fmt_type = fmt_type::S,
        s = s,
      };
    }
    function fi(n: int): fmt {
      return fmt {
        fmt_type = fmt_type::I,
        i = n,
      };
    }
    function fu(n: byte): fmt {
      return fmt {
        fmt_type = fmt_type::U,
        n = n,
      };
    }
    function fp(p: * byte): fmt {
      return fmt {
        fmt_type = fmt_type::P,
        p = p,
      };
    }

    function print(formats: fmt[]): bool {
      var buffer: byte[33];

      for (var i = 0; i < len formats; i = i + 1) {
        var f = formats[i];
        if (f.fmt_type == fmt_type::U) {
          var s = str::utoa(f.n, buffer, f.base || 10);
          if (len s == 0) {
            return false;
          }
          console::print(s);
        }
        else if (f.fmt_type == fmt_type::I) {
          var s = str::itoa(f.i, buffer, f.base || 10);
          if (len s == 0) {
            return false;
          }
          console::print(s);
        }
        else if (f.fmt_type == fmt_type::P) {
          var s = str::utoa(<unsafe byte>f.p, buffer, f.base || 16);
          if (len s == 0) {
            return false;
          }
          console::print(s);
        }
        else if (f.fmt_type == fmt_type::S) {
          console::print(f.s);
        }
        else {
          return false;
        }
      }
      return true;
    }
  }

  // Copy up to `cap destination` elements of `source` into `destination`.
  // Returns the number of elements copied; slices are passed by value, so
  // the caller must update `len` of its destination if needed.
  function copy<T>(destination: T[], source: T[]): byte {
    var length = math::min(cap destination, len source);
    len destination = cap destination;
    for (var i = 0; i < length; i = i + 1) {
      destination[i] = source[i];
    }
    return length;
  }

  function unsafe_copy<T>(destination: * T, source: * T, length: byte): void {
    for (var i = 0; i < length; i = i + 1) {
      destination[unsafe i] = source[unsafe i];
    }
  }
}
