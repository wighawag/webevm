// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;
error Nope(uint256 a, address who);
contract Child {
    uint256 public a; mapping(uint256 => uint256) public m; event Hit(uint256 indexed v, bytes data);
    constructor(uint256 v) payable { require(v != 13, "unlucky"); a = v; }
    function set(uint256 v) external payable returns (uint256) { a += v; m[v] = v; emit Hit(v, msg.data); return a; }
    function get() external view returns (uint256) { return a + m[1]; }
    function failRequire() external { emit Hit(1, ""); a = 5; require(false, "child: no"); }
    function failEmpty() external pure { require(false); }
    function failCustom() external view { revert Nope(7, msg.sender); }
    function failPanic(uint256 z) external pure returns (uint256) { return 1 / z; }
    function failAssert() external pure { assert(false); }
    function burn() external { while (true) a++; }
    function invalid() external pure { assembly { invalid() } }
    function write() external { a = 1; }
    function die(address payable to) external { selfdestruct(to); }
    function deep(uint256 n) external returns (uint256) { emit Hit(n, ""); if (n == 0) return 1; return 1 + this.deep(n - 1); }
    function clear() external { a = 0; m[1] = 0; m[2] = 0; a = 3; a = 0; }
    receive() external payable { a = msg.value; }
}
contract Main {
    uint256 public x; address public made; event Log(uint256 v);
    Child public c;
    constructor(Child child) payable { c = child; }
    function calls() external payable returns (uint256) {
        emit Log(1); x = c.set{value: msg.value}(1); emit Log(2); x += c.get(); c.set(2); emit Log(3); return x; }
    function tryAll() external {
        try c.failRequire() {} catch {} emit Log(10);
        try c.failEmpty() {} catch {} try c.failCustom() {} catch {} try c.failPanic(0) {} catch {} try c.failAssert() {} catch {}
        try c.burn{gas: 9000}() {} catch {} try c.invalid{gas: 5000}() {} catch {}
        emit Log(11); }
    function delegates() external returns (bool ok) {
        bytes memory d = abi.encodeCall(Child.set, (9));
        (ok,) = address(c).delegatecall(d);
        address t = address(c); assembly { ok := callcode(gas(), t, 5, add(d, 32), mload(d), 0, 0) }
        (ok,) = address(this).call(abi.encodeCall(Main.delegateFail, ())); }
    function delegateFail() external { (bool ok, bytes memory r) = address(c).delegatecall(abi.encodeCall(Child.failRequire, ())); ok; assembly { revert(add(r, 32), mload(r)) } }
    function statics() external returns (bool ok) {
        (ok,) = address(c).staticcall{gas: 30000}(abi.encodeCall(Child.write, ()));
        (ok,) = address(c).staticcall(abi.encodeCall(Child.get, ()));
        (ok,) = address(c).staticcall{gas: 60000}(abi.encodeCall(Child.die, (payable(this)))); }
    function creates() external payable {
        made = address(new Child{value: 3}(1)); new Child{salt: bytes32(uint256(1))}(2);
        try new Child(13) {} catch {} try new Child{salt: bytes32(uint256(1))}(2) {} catch {}
        assembly { mstore(0, 0xef) pop(create(0, 31, 1)) pop(create(0, 0, 0)) mstore(0, 0x60ef60005360016000f3) pop(create(0, 22, 10)) pop(create(not(0), 0, 0)) } }
    function dies() external payable { Child k = new Child{value: msg.value}(4); k.die(payable(address(0xbeef))); c.die(payable(address(this))); }
    function precompiles() external returns (bytes32 h, bool ok) {
        h = sha256("abc"); address a = ecrecover(h, 27, h, h); a; h = ripemd160("abc");
        (ok,) = address(4).staticcall(hex"0102"); (ok,) = address(6).staticcall(hex"01"); (ok,) = address(8).staticcall{gas: 100}(hex"01");
        (ok,) = address(9).staticcall(hex"00"); (ok,) = address(0x100).staticcall(hex"00"); (ok,) = address(4).call{value: 1}(""); }
    function edges() external returns (bool ok) {
        (ok,) = address(0xdead).call("hi"); (ok,) = address(c).call{value: 1 ether * 1000000}("");
        (ok,) = address(0xdeaf).call{value: 1}(""); c.deep(4);
        assembly { tstore(1, 2) mstore(0x80, tload(1)) mcopy(0xa0, 0x80, 64) mstore8(0x111, 7) let y := mload(0x300) pop(y) }
        uint256 y = address(c).balance + address(0xdeae).code.length; ok = y > 0; }
    function clear() external { c.clear(); }
    function boom() external { x = 3; emit Log(1); c.failRequire(); }
    function boomCustom() external { c.failCustom(); }
    function oog() external { x = 1; c.burn(); }
    function env() external view returns (bytes32) { return keccak256(abi.encode(blockhash(block.number - 1) != 0, blockhash(block.number), tx.origin, tx.gasprice > 0, block.chainid, block.basefee > 0, msg.sig)); }
    receive() external payable {}
}
