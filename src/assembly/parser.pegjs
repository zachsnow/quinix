Directives
  = ds:(_ CommentedDirective? _ Terminator)* _ d:CommentedDirective? {
    return new AssemblyProgram([
      ...ds.map((d: any) => d[1]).filter((d: any): d is Directive => !!d),
      ...d ? [d] : [],
    ]);
  }

Terminator
  = "\r\n" // End of line.
  / "\n"

CommentedDirective
  = d:Directive _ Comment { return d; }
  / d:Directive { return d; }
  / Comment { return; }

Directive
  = constant:Constant
  / data:Data
  / instruction:Instruction { return new InstructionDirective(instruction).at(location(), text(), options); }
  / label:Label

Comment
  = ";" [^\r\n]* { return; }

Constant
  = "constant" __ r:DestinationRegister __ reference:Reference { return new ConstantDirective(r, new ReferenceConstant(reference).at(location(), text(), options)).at(location(), text(), options); }
  / "constant" __ r:DestinationRegister __ number:Float { return new ConstantDirective(r, new ImmediateConstant(number)).at(location(), text(), options); }
  / "constant" __ r:DestinationRegister __ number:Number { return new ConstantDirective(r, new ImmediateConstant(number)).at(location(), text(), options); }

Data
  = "data" __ reference:Reference __ numbers:NumberList { return new DataDirective(reference, new ImmediatesData(numbers)).at(location(), text(), options); }
  / "data" __ reference:Reference __ string:String { return new DataDirective(reference, new TextData(string)).at(location(), text(), options); }
  / "data" __ reference:Reference __ id:Reference { return new DataDirective(reference, new ReferenceData(id).at(location(), text(), options)).at(location(), text(), options); }

Label
  = reference:Reference ":" { return new LabelDirective(reference).at(location(), text(), options); }

Instruction
  = _ operation:BinaryUpdateOperation __ dr:DestinationRegister __ sr0:SourceRegister __ sr1:SourceRegister _ { return Instruction.createOperation(operation, dr, sr0, sr1); }
  / _ operation:UnaryUpdateOperation __ dr:DestinationRegister __ sr0:SourceRegister _ { return Instruction.createOperation(operation, dr, sr0); }
  / _ operation:BinaryOperation __ sr0:SourceRegister __ sr1:SourceRegister _ { return Instruction.createOperation(operation, undefined, sr0, sr1); }
  / _ operation:UnaryOperation __ sr0:SourceRegister _ { return Instruction.createOperation(operation, undefined, sr0); }
  / _ operation:NullaryOperation _ { return Instruction.createOperation(operation); }

BinaryUpdateOperation
  = "add" { return Operation.ADD; }
  / "sub" { return Operation.SUB; }
  / "mul" { return Operation.MUL; }
  / "div" { return Operation.DIV; }
  / "mod" { return Operation.MOD; }
  / "and" { return Operation.AND; }
  / "or" { return Operation.OR; }
  / "shl" { return Operation.SHL; }
  / "shr" { return Operation.SHR; }
  / "eq" { return Operation.EQ; }
  / "neq" { return Operation.NEQ; }
  / "lt" { return Operation.LT; }
  / "gt" { return Operation.GT; }
  / "fadd" { return Operation.FADD; }
  / "fsub" { return Operation.FSUB; }
  / "fmul" { return Operation.FMUL; }
  / "fdiv" { return Operation.FDIV; }
  / "feq" { return Operation.FEQ; }
  / "flt" { return Operation.FLT; }
  / "fgt" { return Operation.FGT; }
  / "slt" { return Operation.SLT; }
  / "sgt" { return Operation.SGT; }
  / "sdiv" { return Operation.SDIV; }
  / "smod" { return Operation.SMOD; }
  / "sar" { return Operation.SAR; }

UnaryUpdateOperation
  = "load" { return Operation.LOAD; }
  / "store" { return Operation.STORE; }
  / "mov" { return Operation.MOV; }
  / "not" { return Operation.NOT; }
  / "itof" { return Operation.ITOF; }
  / "utof" { return Operation.UTOF; }
  / "ftoi" { return Operation.FTOI; }

BinaryOperation
  = "rjnz" { return Operation.RJNZ; }
  / "rjz" { return Operation.RJZ; }
  / "jz" { return Operation.JZ; }
  / "jnz" { return Operation.JNZ; }

UnaryOperation
  = "rjmp" { return Operation.RJMP; }
  / "jmp" { return Operation.JMP; }
  / "int" { return Operation.INT; }

NullaryOperation
  = "halt" { return Operation.HALT; }
  / "wait" { return Operation.WAIT; }
  / "nop" { return Operation.NOP; }

SourceRegister
  = "ip" { return Register.IP; }
  / dr:DestinationRegister { return dr; }

DestinationRegister
  = "r" digits:[0-9]+ {
    const name = "r" + digits.join('');
    const index = Register.genericRegisters.indexOf(name);
    if (index === -1) {
      error(`invalid register ${name}`);
    }
    return index;
  }

Reference
  = "@" id:QualifiedIdentifier { return new Reference(id); }
  / "@" id:QuotedIdentifier { return new Reference(id); }

QualifiedIdentifier
  = i:Identifier tail:("::" Identifier)* { return [i, ...tail.map((t: any) => t[1])].join('::'); }

Identifier
  = character:[a-zA-Z_] characters:[a-zA-Z_0-9\$]* { return character + characters.join(''); }

QuotedIdentifier
  = "`" characters:[^`\r\n]* "`" { return characters.join(''); }

Float
  = "-Inf" { return floatToInt(-Infinity); }
  / "Inf" { return floatToInt(Infinity); }
  / "NaN" { return floatToInt(NaN); }
  / sign:"-"? whole:[0-9]+ "." frac:[0-9]+ exp:Exponent? "f" { const f = parseFloat((sign || '') + whole.join('') + '.' + frac.join('') + (exp || '')); if (!Number.isFinite(f)) { error('float literal out of range; use Inf or -Inf'); } return floatToInt(f); }
  / sign:"-"? whole:[0-9]+ exp:Exponent "f" { const f = parseFloat((sign || '') + whole.join('') + (exp || '')); if (!Number.isFinite(f)) { error('float literal out of range; use Inf or -Inf'); } return floatToInt(f); }

Exponent
  = [eE] sign:[+-]? digits:[0-9]+ { return 'e' + (sign || '') + digits.join(''); }

// Immediates must fit in 32 bits: -2^31 through 2^32-1. Negative values are
// encoded as two's complement.
Number
  = "-" n:UnsignedNumber {
    if (n > 0x80000000n) {
      error(`immediate ${text()} does not fit in 32 bits`);
    }
    return Number((-n) & 0xffffffffn);
  }
  / n:UnsignedNumber {
    if (n > 0xffffffffn) {
      error(`immediate ${text()} does not fit in 32 bits`);
    }
    return Number(n);
  }

UnsignedNumber
  = "0x" digits:[0-9a-fA-F]+ { return BigInt("0x" + digits.join('')); }
  / "0b" digits:[01]+ { return BigInt("0b" + digits.join('')); }
  / digits:[0-9]+ { return BigInt(digits.join('')); }

NumberList
  = number:Number tail:(__ Number)* { return [ number, ...tail.map((t: any) => t[1]) ]; }

String
  = "'" characters:Char* "'" { return characters.join(''); }

Char
  = "\\\\" { return "\\"; }
  / "\\'" { return "'"; }
  / "\\n" { return "\n"; }
  / "\\r" { return "\r"; }
  / "\\t" { return "\t"; }
  / "\\0" { return "\0"; }
  / [^\\\r\n']

_ "whitespace"
  = [ \t]*

__ "whitespace"
  = [ \t]+
