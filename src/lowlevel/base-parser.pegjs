///////////////////////////////////////////////////////////////////////
// Literals and base constructs.
///////////////////////////////////////////////////////////////////////
TagList
    = tags:("." [a-z]+ _)* { return tags.map((t: any) => '.' + t[1].join('')); }

QualifiedIdentifier
  = i:Identifier tail:("::" Identifier)* { return [i, ...tail.map((t: any) => t[1])].join('::'); }

Identifier
  = !Tokens character:[a-zA-Z_] characters:IdentifierCharacter* { return character + characters.join(''); }
  / GlobalToken

IdentifierCharacter
  = [a-zA-Z_0-9]

IdentifierList
    = id:Identifier ids:(_ "," _ Identifier)* { return [id, ...ids.map((t: any) => t[3])];}

IntLiteral
  = i:UnboundedIntLiteral {
    if (i > 0xffffffff) {
      error(`integer literal ${text()} does not fit in 32 bits`);
    }
    return i;
  }

UnboundedIntLiteral
  = "0x" digits:[0-9a-fA-F]+ { return parseInt(digits.join(''), 16); }
  / "0b" digits:[01]+ { return parseInt(digits.join(''), 2); }
  / digits:[0-9]+ { return parseInt(digits.join(''), 10); }

FloatLiteral
  = "-Inf" !IdentifierCharacter { return floatToInt(-Infinity); }
  / "Inf" !IdentifierCharacter { return floatToInt(Infinity); }
  / "NaN" !IdentifierCharacter { return floatToInt(NaN); }
  / sign:"-"? whole:[0-9]+ "." frac:[0-9]+ exp:Exponent? "f" { const f = parseFloat((sign || '') + whole.join('') + '.' + frac.join('') + (exp || '')); if (!Number.isFinite(f)) { error('float literal out of range; use Inf or -Inf'); } return floatToInt(f); }
  / sign:"-"? whole:[0-9]+ exp:Exponent "f" { const f = parseFloat((sign || '') + whole.join('') + (exp || '')); if (!Number.isFinite(f)) { error('float literal out of range; use Inf or -Inf'); } return floatToInt(f); }

Exponent
  = [eE] sign:[+-]? digits:[0-9]+ { return 'e' + (sign || '') + digits.join(''); }

CharLiteral
  = "'" character:SingleQuoteChar "'" { return character; }

StringLiteral
  = "\"" characters:DoubleQuoteChar* "\"" { return characters.join(''); }

BoolLiteral
  = "true" !IdentifierCharacter { return true; }
  / "false" !IdentifierCharacter { return false; }

SingleQuoteChar
  = EscapedChar
  / $([\uD800-\uDBFF] [\uDC00-\uDFFF]) // A code point outside the BMP.
  / [^\\\n']

DoubleQuoteChar
  = EscapedChar
  / [^\\\n"]

EscapedChar
  = "\\\\" { return "\\"; }
  / "\\'" { return "'"; }
  / "\\\"" { return "\""; }
  / "\\n" { return "\n"; }
  / "\\t" { return "\t"; }
  / "\\r" { return "\r"; }
  / "\\0" { return "\0"; }
  / "\\x" d1:[0-9a-fA-F] d2:[0-9a-fA-F] { return String.fromCharCode(parseInt(d1 + d2, 16)); }

_ "commented whitespace"
  = Whitespace (Comment Whitespace)* { return; }

Comment
  = "//" [^\n]* "\n"

Whitespace
  = [ \t\r\n]* { return; }

Tokens
  = LenToken / CapacityToken
  / NullToken / VoidToken / ByteToken / IntToken / FloatToken
  / SizeofToken / DefaultToken
  / NewToken / DeleteToken
  / UnsafeToken
  / IfToken / ElseToken
  / WhileToken / ForToken
  / VarToken
  / ReturnToken / BreakToken / ContinueToken
  / NamespaceToken / UsingToken
  / GlobalToken / TypeToken / FunctionToken

LenToken = tok:"len" !IdentifierCharacter { return tok; }
CapacityToken = tok:"cap" !IdentifierCharacter { return tok; }
NullToken = tok:"null" !IdentifierCharacter { return tok; }
ByteToken = tok:"byte" !IdentifierCharacter { return tok; }
IntToken = tok:"int" !IdentifierCharacter { return tok; }
FloatToken = tok:"float" !IdentifierCharacter { return tok; }
VoidToken = tok:"void" !IdentifierCharacter { return tok; }
SizeofToken = tok:"sizeof" !IdentifierCharacter { return tok; }
NewToken = tok:"new" !IdentifierCharacter { return tok; }
UnsafeToken = tok:"unsafe" !IdentifierCharacter { return tok; }
IfToken = tok:"if" !IdentifierCharacter { return tok; }
ElseToken = tok:"else" !IdentifierCharacter { return tok; }
ForToken = tok:"for" !IdentifierCharacter { return tok; }
WhileToken = tok:"while" !IdentifierCharacter { return tok; }
VarToken = tok:"var" !IdentifierCharacter { return tok; }
ReturnToken = tok:"return" !IdentifierCharacter { return tok; }
BreakToken = tok:"break" !IdentifierCharacter { return tok; }
ContinueToken = tok:"continue" !IdentifierCharacter { return tok; }
DeleteToken = tok:"delete" !IdentifierCharacter { return tok; }
NamespaceToken = tok:"namespace" !IdentifierCharacter { return tok; }
UsingToken = tok:"using" !IdentifierCharacter { return tok; }
GlobalToken = tok:"global" !IdentifierCharacter { return tok; }
TypeToken = tok:"type" !IdentifierCharacter { return tok; }
FunctionToken = tok:"function" !IdentifierCharacter { return tok; }

// Unused tokens.
DefaultToken = tok:"default" !IdentifierCharacter { return tok; }
