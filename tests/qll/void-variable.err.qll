// @expect-error: expected non-void type
function f(): void { }
function main(): byte {
  var x = f();
  return 0;
}
