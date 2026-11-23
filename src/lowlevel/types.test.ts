import { parse as _parse } from './types-parser';
import {
  Type, ArrayType, SliceType, PointerType, StructType,
  IdentifierType, BuiltinType, FunctionType, TemplateType,
  TemplateInstantiationType, DotType,
  SuffixType,
} from './types';
import { TypeChecker, KindChecker } from './typechecker';
import { NamespaceDeclaration, TypeDeclaration, TemplateTypeDeclaration } from './lowlevel';

describe('Types', () => {
  const parse: (text: string) => Type = _parse;

  const defaultNamespace = new NamespaceDeclaration('global', [
    ...NamespaceDeclaration.builtins,
  ]);
  const defaultContext = new TypeChecker(defaultNamespace)

  function kindcheck(s: string, context?: TypeChecker): Type{
    const type = parse(s);
    type.kindcheck(context || defaultContext, new KindChecker());
    return type;
  }

  test('parse', () => {
    expect(parse('byte')).toBeInstanceOf(BuiltinType);
    expect(parse('byte').toString()).toBe('byte');

    expect(parse('bool')).toBeInstanceOf(IdentifierType);
    expect(parse('bool').toString()).toBe('bool');

    expect(parse('void')).toBeInstanceOf(BuiltinType);
    expect(parse('void').toString()).toBe('void');

    expect(parse('byte[]')).toBeInstanceOf(SliceType);
    expect(parse('byte[]').toString()).toBe('byte[]');

    expect(parse('struct { x: byte; }')).toBeInstanceOf(StructType);
    expect(parse('struct { x: byte; }').toString()).toBe(`struct {\n  x: byte;\n}`);

    expect(parse('* byte')).toBeInstanceOf(PointerType);
    expect(parse('* byte').toString()).toBe('* byte');

    expect(parse('** byte')).toBeInstanceOf(PointerType);
    expect(parse('* * byte').toString()).toBe('* * byte');

    expect(parse('*byte[]')).toBeInstanceOf(PointerType);
    expect((parse('*byte[]') as PointerType).dereference()).toBeInstanceOf(SliceType);
    expect(parse('* byte []').toString()).toBe('* byte[]');

    expect(parse('(byte, byte) => int')).toBeInstanceOf(FunctionType);
    expect(parse('(byte, byte) => int').toString()).toBe('(byte, byte) => int');

    expect(parse('foo.bar')).toBeInstanceOf(DotType);
    expect(parse('foo.bar').toString()).toBe('(foo).bar');
    expect(parse('foo.bar[]')).toBeInstanceOf(SliceType);
    expect(parse('foo.bar[]').toString()).toBe('(foo).bar[]');

    expect(parse('* vector<T>')).toBeInstanceOf(PointerType);
  });

  describe('Equality / Conversion', () => {
    test('identifier equality', () => {
      const ns = new NamespaceDeclaration('global', [
        new TypeDeclaration('num', Type.Byte),
        ...NamespaceDeclaration.builtins,
      ]);
      const context = new TypeChecker(ns);

      // Equal to self.
      expect(kindcheck('byte').isEqualTo(kindcheck('byte'))).toBe(true);
      expect(kindcheck('void').isEqualTo(kindcheck('void'))).toBe(true);
      expect(kindcheck('bool').isEqualTo(kindcheck('bool'))).toBe(true);
      expect(kindcheck('string').isEqualTo(kindcheck('string'))).toBe(true);
      expect(kindcheck('num', context).isEqualTo(kindcheck('num', context))).toBe(true);

      // Not equal nominal binding.
      expect(kindcheck('byte').isEqualTo(kindcheck('bool'))).toBe(false);
      expect(kindcheck('bool').isEqualTo(kindcheck('byte'))).toBe(false);

      expect(kindcheck('byte[]').isEqualTo(kindcheck('string'))).toBe(false);
      expect(kindcheck('string').isEqualTo(kindcheck('byte[]'))).toBe(false);

      expect(kindcheck('byte').isEqualTo(kindcheck('num', context))).toBe(false);
      expect(kindcheck('num', context).isEqualTo(kindcheck('byte'))).toBe(false);
    });

    test('identifier ', () => {
      // Convertible to self.
      expect(kindcheck('byte').isConvertibleTo(kindcheck('byte'))).toBe(true);
      expect(kindcheck('void').isConvertibleTo(kindcheck('void'))).toBe(true);
      expect(kindcheck('bool').isConvertibleTo(kindcheck('bool'))).toBe(true);

      // Byte/bool are both numeric.
      expect(kindcheck('byte').isConvertibleTo(kindcheck('bool'))).toBe(true);
      expect(kindcheck('bool').isConvertibleTo(kindcheck('byte'))).toBe(true);

      // Void is not convertible to anything.
      expect(kindcheck('void').isConvertibleTo(kindcheck('bool'))).toBe(false);
      expect(kindcheck('void').isConvertibleTo(kindcheck('byte'))).toBe(false);
      expect(kindcheck('bool').isConvertibleTo(kindcheck('void'))).toBe(false);
      expect(kindcheck('byte').isConvertibleTo(kindcheck('void'))).toBe(false);

      // Strings are just byte arrays.
      expect(kindcheck('byte[]').isConvertibleTo(kindcheck('string'))).toBe(true);
      expect(kindcheck('string').isConvertibleTo(kindcheck('byte[]'))).toBe(true);
    });

    test('structs', () => {
      expect(kindcheck('struct { x: byte; }').isConvertibleTo(kindcheck('struct { x: byte; }'))).toBe(true);
      expect(kindcheck('struct { x: byte; y: byte; }').isConvertibleTo(kindcheck('struct { x: byte; y: byte; }'))).toBe(true);
      expect(kindcheck('struct { x: byte; }').isEqualTo(kindcheck('struct { x: byte; }'))).toBe(true);
      expect(kindcheck('struct { x: byte; y: byte; }').isEqualTo(kindcheck('struct { x: byte; y: byte; }'))).toBe(true);

      expect(kindcheck('struct { x: byte; }').isConvertibleTo(kindcheck('struct { x: byte; y: byte; }'))).toBe(false);
      expect(kindcheck('struct { x: byte; y: byte; }').isConvertibleTo(kindcheck('struct { x: byte; }'))).toBe(false);
      expect(kindcheck('struct { x: byte; }').isEqualTo(kindcheck('struct { x: byte; y: byte; }'))).toBe(false);
      expect(kindcheck('struct { x: byte; y: byte; }').isEqualTo(kindcheck('struct { x: byte; }'))).toBe(false);

      expect(kindcheck('struct { x: bool; }').isConvertibleTo(kindcheck('struct { x: byte; }'))).toBe(true);
      expect(kindcheck('struct { x: bool; }').isEqualTo(kindcheck('struct { x: byte; }'))).toBe(false);
      expect(kindcheck('struct { x: byte; }').isConvertibleTo(kindcheck('struct { x: bool; }'))).toBe(true);
      expect(kindcheck('struct { x: byte; }').isEqualTo(kindcheck('struct { x: bool; }'))).toBe(false);

      expect(kindcheck('(struct { x: bool; }).x').isEqualTo(kindcheck('byte'))).toBe(false);
      expect(kindcheck('(struct { x: bool; }).x').isEqualTo(kindcheck('bool'))).toBe(true);
      expect(kindcheck('(struct { x: bool; }).x').isConvertibleTo(kindcheck('byte'))).toBe(true);
      expect(kindcheck('(struct { x: bool; }).x').isConvertibleTo(kindcheck('bool'))).toBe(true);
      expect(kindcheck('byte').isEqualTo(kindcheck('(struct { x: bool; }).x'))).toBe(false);
      expect(kindcheck('bool').isEqualTo(kindcheck('(struct { x: bool; }).x'))).toBe(true);
      expect(kindcheck('byte').isConvertibleTo(kindcheck('(struct { x: bool; }).x'))).toBe(true);
      expect(kindcheck('bool').isConvertibleTo(kindcheck('(struct { x: bool; }).x'))).toBe(true);
    });

    test('structs', () => {
      const ns = new NamespaceDeclaration('global', [
        new TypeDeclaration('s', parse('struct { x: bool; }')),
        ...NamespaceDeclaration.builtins,
      ]);
      const context = new TypeChecker(ns);

      expect(kindcheck('s.x', context).isEqualTo(kindcheck('byte'))).toBe(false);
      expect(kindcheck('s.x', context).isEqualTo(kindcheck('bool'))).toBe(true);
      expect(kindcheck('s.x', context).isConvertibleTo(kindcheck('byte'))).toBe(true);
      expect(kindcheck('s.x', context).isConvertibleTo(kindcheck('bool'))).toBe(true);
      expect(kindcheck('byte').isEqualTo(kindcheck('s.x', context))).toBe(false);
      expect(kindcheck('bool').isEqualTo(kindcheck('s.x', context))).toBe(true);
      expect(kindcheck('byte').isConvertibleTo(kindcheck('s.x', context))).toBe(true);
      expect(kindcheck('bool').isConvertibleTo(kindcheck('s.x', context))).toBe(true);
    });

    test('structs', () => {
      const ns = new NamespaceDeclaration('global', [
        new TypeDeclaration('d', parse('struct { x: struct { y: bool; }; }')),
        ...NamespaceDeclaration.builtins,
      ]);
      const context = new TypeChecker(ns);
      expect(kindcheck('d.x.y', context).isEqualTo(kindcheck('byte'))).toBe(false);
      expect(kindcheck('d.x.y', context).isEqualTo(kindcheck('bool'))).toBe(true);
      expect(kindcheck('d.x.y', context).isConvertibleTo(kindcheck('byte'))).toBe(true);
      expect(kindcheck('d.x.y', context).isConvertibleTo(kindcheck('bool'))).toBe(true);
      expect(kindcheck('byte').isEqualTo(kindcheck('d.x.y', context))).toBe(false);
      expect(kindcheck('bool').isEqualTo(kindcheck('d.x.y', context))).toBe(true);
      expect(kindcheck('byte').isConvertibleTo(kindcheck('d.x.y', context))).toBe(true);
      expect(kindcheck('bool').isConvertibleTo(kindcheck('d.x.y', context))).toBe(true);
    });

    test('templates', () => {
      const idType = new TemplateType(
        ['T'],
        new FunctionType(
          [ new IdentifierType('T') ],
          new IdentifierType('T'),
        ),
      );

      const ns = new NamespaceDeclaration('global', [
        new TypeDeclaration('id', idType),
        ...NamespaceDeclaration.builtins,
      ]);

      const context = new TypeChecker(ns);

      expect(kindcheck('id<byte>', context).isEqualTo(kindcheck('(byte) => byte'))).toBe(true);
      expect(kindcheck('id<byte>', context).isConvertibleTo(kindcheck('(byte) => byte'))).toBe(true);
      expect(kindcheck('id<bool>', context).isEqualTo(kindcheck('(byte) => byte'))).toBe(false);
      expect(kindcheck('id<bool>', context).isConvertibleTo(kindcheck('(byte) => byte'))).toBe(true);
    });

    test('sized/unsized arrays', () => {
      expect(kindcheck('byte[0]').isConvertibleTo(kindcheck('byte[0]'))).toBe(true);
      expect(kindcheck('byte[0]').isConvertibleTo(kindcheck('byte[1]'))).toBe(false);
      expect(kindcheck('byte[1]').isConvertibleTo(kindcheck('byte[0]'))).toBe(false);

      expect(kindcheck('byte[0]').isEqualTo(kindcheck('byte[0]'))).toBe(true);
      expect(kindcheck('byte[0]').isEqualTo(kindcheck('byte[1]'))).toBe(false);
      expect(kindcheck('byte[1]').isEqualTo(kindcheck('byte[0]'))).toBe(false);

      expect(kindcheck('byte[]').isConvertibleTo(kindcheck('byte[1]'))).toBe(false);
      // Array-to-slice is an assignment conversion, not type convertibility.
      expect(kindcheck('byte[1]').isConvertibleTo(kindcheck('byte[]'))).toBe(false);
      expect(kindcheck('byte[1]').isAssignableTo(kindcheck('byte[]'))).toBe(true);
      expect(kindcheck('* byte[1]').isAssignableTo(kindcheck('byte[]'))).toBe(true);
      expect(kindcheck('* byte[1]').isConvertibleTo(kindcheck('* byte[]'))).toBe(false);
      expect(kindcheck('byte[]').isConvertibleTo(kindcheck('byte[]'))).toBe(true);

      expect(kindcheck('byte[]').isEqualTo(kindcheck('byte[1]'))).toBe(false);
      expect(kindcheck('byte[1]').isEqualTo(kindcheck('byte[]'))).toBe(false);
      expect(kindcheck('byte[]').isEqualTo(kindcheck('byte[]'))).toBe(true);

      expect(kindcheck('byte[]').isEqualTo(kindcheck('bool[]'))).toBe(false);
      expect(kindcheck('byte[]').isConvertibleTo(kindcheck('bool[]'))).toBe(true);
      expect(kindcheck('bool[]').isEqualTo(kindcheck('byte[]'))).toBe(false);
      expect(kindcheck('bool[]').isConvertibleTo(kindcheck('byte[]'))).toBe(true);

      // String literal (sized array) converts to string (slice)
      expect(kindcheck('byte[5]').isAssignableTo(kindcheck('string'))).toBe(true);
      expect(kindcheck('string').isConvertibleTo(kindcheck('byte[5]'))).toBe(false);
    });

    test('functions', () => {
      expect(kindcheck('() => void').isEqualTo(kindcheck('() => void'))).toBe(true);
      expect(kindcheck('() => byte').isEqualTo(kindcheck('() => byte'))).toBe(true);
      expect(kindcheck('() => byte').isEqualTo(kindcheck('() => bool'))).toBe(false);
      expect(kindcheck('() => byte').isConvertibleTo(kindcheck('() => bool'))).toBe(true);
    });
  });

  describe('Kindchecking', () => {
    test('invalid recursive type: type num = num', () => {
      const ns = new NamespaceDeclaration('global', [
        new TypeDeclaration('num', parse('num')),
        ...NamespaceDeclaration.builtins,
      ]);
      const context = new TypeChecker(ns);
      ns.kindcheck(context);
      expect(context.errors[0].text).toBe(`recursive type num`);
    });

    test('invalid recursive type: type num = number; type number = num;', () => {
      const ns = new NamespaceDeclaration('global', [
        new TypeDeclaration('number', parse('num')),
        new TypeDeclaration('num', parse('number')),
      ]);
      const context = new TypeChecker(ns);
      ns.kindcheck(context);
      // Only one error is generated due to early return after first kindcheck
      expect(context.errors[0].text).toBe(`recursive type number`);
    });

    test('invalid recursive type: type num = * num', () => {
      const ns = new NamespaceDeclaration('global', [
        new TypeDeclaration('num', parse('* num')),
        ...NamespaceDeclaration.builtins,
      ]);
      const context = new TypeChecker(ns);
      ns.kindcheck(context);
      expect(context.errors[0].text).toBe(`recursive type num`);
    });

    test('invalid recursive type: type num = * number; type number = num;', () => {
      const ns = new NamespaceDeclaration('global', [
        new TypeDeclaration('num', parse('* number')),
        new TypeDeclaration('number', parse('* num')),
        ...NamespaceDeclaration.builtins,
      ]);
      const context = new TypeChecker(ns);
      ns.kindcheck(context);
      // Only one error is generated due to early return after first kindcheck
      expect(context.errors[0].text).toBe(`recursive type num`);
    });

    test('invalid recursive type: type num = struct { x: num; }', () => {
      const ns = new NamespaceDeclaration('global', [
        new TypeDeclaration('num', parse('struct { x: num; }')),
        ...NamespaceDeclaration.builtins,
      ]);
      const context = new TypeChecker(ns);
      ns.kindcheck(context);
      expect(context.errors[0].text).toBe(`recursive type num`);
    });

    test('invalid recursive type: type num = num[] (requires struct wrapper)', () => {
      const ns = new NamespaceDeclaration('global', [
        new TypeDeclaration('num', parse('num[]')),
        ...NamespaceDeclaration.builtins,
      ]);
      const context = new TypeChecker(ns);
      ns.kindcheck(context);
      expect(context.errors[0].text).toBe(`recursive type num`);
    });

    test('valid recursive type: type num = struct { x: num[]; }', () => {
      const ns = new NamespaceDeclaration('global', [
        new TypeDeclaration('num', parse('struct { x: num[]; }')),
      ]);
      const context = new TypeChecker(ns);
      ns.kindcheck(context);
      expect(context.errors.length).toBe(0);
    });

    test('valid recursive type: type num = struct { x: * num; }', () => {
      const ns = new NamespaceDeclaration('global', [
        new TypeDeclaration('num', parse('struct { x: * num; }')),
      ]);
      const context = new TypeChecker(ns);
      ns.kindcheck(context);
      expect(context.errors.length).toBe(0);
    });

    test('valid recursive type: type point = struct { x: byte; y: byte; add: (byte, byte) => point; };', () => {
      const ns = new NamespaceDeclaration('global', [
        new TypeDeclaration('point', parse('struct { x: byte; y: byte; add: (byte, byte) => point; }')),
      ]);
      const context = new TypeChecker(ns);
      ns.kindcheck(context);
      expect(context.errors.length).toBe(0);
    });
  });

  const range = {
    start: { line: 0, column: 0 },
  };
  const text = 'some expression';

  test('build array', () => {
    const t1 = new IdentifierType('t1');
    expect(SuffixType.build(t1, [])).toBe(t1);

    // T[] now creates a SliceType
    expect(SuffixType.build(t1, [{ size: undefined, range, text }])).toBeInstanceOf(SliceType);

    // T[7] creates an ArrayType
    expect(SuffixType.build(t1, [{ size: 7, range, text }])).toBeInstanceOf(ArrayType);

    // T[7][] creates a SliceType containing ArrayType[7]
    let parsed = SuffixType.build(t1, [{ size: 7, range, text }, {size: undefined, range, text }]);
    expect(parsed).toBeInstanceOf(SliceType);

    let t = parsed as SliceType;
    expect(t.index()).toBeInstanceOf(ArrayType);

    const nested = t.index() as ArrayType;
    expect(nested.index()).toBe(t1);
    expect(nested.length === 7);
  });

  describe('dots', () => {
    test('simple dotted type', () => {
      const s = new StructType(
        [ { identifier: 'foo', type: Type.Byte }]
      );
      const d = new DotType(s, 'foo');
      const context = new TypeChecker(new NamespaceDeclaration('global', []));
      d.kindcheck(context, new KindChecker());

      expect(d.resolve()).toBe(Type.Byte);
      expect(d.toString().replace(/\n/g, '')).toBe('(struct {  foo: byte;}).foo');
    });
  });

  describe('templates', () => {
    test('simple instantiation', () => {
      const dec = new TemplateTypeDeclaration('t', ['A', 'B'], parse('(A, * B) => B'));
      const ns = new NamespaceDeclaration('global', [
        dec,
        new TypeDeclaration('num', Type.Byte),
      ]);

      const context = new TypeChecker(ns);
      ns.kindcheck(context);

      const num = parse('num');
      num.kindcheck(context, new KindChecker());

      expect(dec.type.instantiate(context, new KindChecker(), [ Type.Byte, num ]).toString()).toBe('(byte, * num) => num');

    });
  });
});
