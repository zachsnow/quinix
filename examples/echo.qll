function main(): byte {
  var buffer: byte[0x100];
  std::console::print("Say something! ");
  var n = std::console::input(buffer);
  if (n == -1) {
    return -1;
  }
  std::console::print(buffer[0:n]);
  std::console::print("\n");
  return 0;
}
