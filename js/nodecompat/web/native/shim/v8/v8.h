// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The part of V8's interface that Node's sources here use, over the engine
// the module runs in (glue.ts has the functions imported below).
//
// A handle is a number, the place of a value in a table of glue.ts, and a
// Value* is that number too: objects of these classes have no memory of their
// own, and `this` is never read. Local handles are released with their
// HandleScope; those of Global have odd numbers and stay until Reset().
//
// The memory of an ArrayBuffer is not the module's. BackingStore is memory
// here, which ArrayBuffer::New() copies out; ArrayBuffer::Data() and
// Buffer::Data() copy in, for reading. What shares memory with JavaScript for
// longer (AliasedBuffer) asks for ArrayBuffer::Shared().
#ifndef UNKERNEL_V8_H_
#define UNKERNEL_V8_H_

#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <functional>
#include <memory>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <tuple>
#include <type_traits>
#include <utility>
#include <vector>

#define V8_EXPORT
#define V8_INLINE inline
#define V8_NOINLINE
#define V8_WARN_UNUSED_RESULT
#define V8_MAJOR_VERSION 13
#define V8_MINOR_VERSION 6
#define V8_STR_(x) #x
#define KW_IMPORT(name) __attribute__((import_module("v8"), import_name(#name)))

namespace kw {
using H = uint32_t;
// The kinds of is(), in the order of glue.ts's tests.
enum Kind { kUndefined, kNull, kTrue, kFalse, kBoolean, kString, kSymbol, kNumber, kInt32, kUint32, kBigInt, kObject, kFunction, kArray, kArrayBuffer, kSharedArrayBuffer, kArrayBufferView, kTypedArray,
	kUint8Array, kUint32Array, kInt32Array, kFloat64Array, kBigInt64Array, kBigUint64Array, kInt8Array, kInt16Array, kUint16Array, kFloat32Array, kDataView, kPromise, kMap, kSet, kDate, kRegExp, kNativeError, kExternal, kPrivate, kName, kProxy, kModuleNamespaceObject, kNodeBuffer, kConstructor };
// The kinds of make().
enum Make { mObject, mArray, mUndefined, mNull, mTrue, mFalse, mEmptyString, mMap, mSet, mResolver, mGlobal, mNullProto };
KW_IMPORT(is) bool is(H v, int kind);
KW_IMPORT(make) H make(int kind);
KW_IMPORT(number) H number(double v);
KW_IMPORT(date) H date(double t);
KW_IMPORT(serializer_write) bool serializer_write(H serializer, H v);
KW_IMPORT(serializer_read) H serializer_read(H serializer);
KW_IMPORT(bigint) H bigint(int64_t v, bool is_unsigned);
KW_IMPORT(utf8) H utf8(const char* s, int len);
KW_IMPORT(latin1) H latin1(const uint8_t* s, int len);
KW_IMPORT(utf16) H utf16(const uint16_t* s, int len);
KW_IMPORT(symbol) H symbol(H description, bool shared);
KW_IMPORT(well_known) H well_known(const char* name, int len);
KW_IMPORT(private_symbol) H private_symbol(H description);
KW_IMPORT(external) H external(const void* p);
KW_IMPORT(external_value) void* external_value(H v);
KW_IMPORT(to_number) double to_number(H v);
KW_IMPORT(to_bigint) int64_t to_bigint(H v, bool* lossless);
KW_IMPORT(coerce) H coerce(H v, int kind);  // kString, kNumber, kObject, kBoolean, kInt32, kUint32
KW_IMPORT(get) H get(H o, H key);
KW_IMPORT(get_index) H get_index(H o, uint32_t i);
KW_IMPORT(set) int set(H o, H key, H v);
KW_IMPORT(set_index) int set_index(H o, uint32_t i, H v);
KW_IMPORT(has) int has(H o, H key, bool own);
KW_IMPORT(remove) int remove(H o, H key);
KW_IMPORT(define) int define(H o, H key, H v, int attributes);
KW_IMPORT(define_accessor) void define_accessor(H o, H key, H getter, H setter, int attributes);
KW_IMPORT(own_names) H own_names(H o);
KW_IMPORT(set_proto) int set_proto(H o, H proto);
KW_IMPORT(class_name) H class_name(H o);
KW_IMPORT(equals) bool equals(H a, H b, int how);  // 0 ===, 1 Object.is, 2 ==
KW_IMPORT(array_length) uint32_t array_length(H v);
KW_IMPORT(array_of) H array_of(const H* v, size_t n);
KW_IMPORT(object_of) H object_of(H proto, const H* names, const H* values, size_t n);
KW_IMPORT(call) H call(H f, H self, int argc, const H* argv);
KW_IMPORT(construct) H construct(H f, int argc, const H* argv);
KW_IMPORT(function) H function(const void* callback, H data, H name, int length);
KW_IMPORT(template_new) H template_new(const void* callback, H data, int length, H signature);
KW_IMPORT(template_set) void template_set(H t, H key, H v, int attributes);
KW_IMPORT(template_accessor) void template_accessor(H t, H key, H getter, H setter, int attributes);
KW_IMPORT(template_part) H template_part(H t, int which);  // 0 PrototypeTemplate, 1 InstanceTemplate
KW_IMPORT(template_inherit) void template_inherit(H t, H parent);
KW_IMPORT(template_name) void template_name(H t, H name);
KW_IMPORT(template_fields) void template_fields(H t, int n);
KW_IMPORT(template_function) H template_function(H t);
KW_IMPORT(template_object) H template_object();
KW_IMPORT(template_instance) H template_instance(H t);
KW_IMPORT(template_has_instance) bool template_has_instance(H t, H v);
KW_IMPORT(fields_count) int fields_count(H o);
KW_IMPORT(field_get) H field_get(H o, int i);
KW_IMPORT(field_set) void field_set(H o, int i, H v);
KW_IMPORT(field_pointer) void* field_pointer(H o, int i);
KW_IMPORT(field_set_pointer) void field_set_pointer(H o, int i, const void* p);
KW_IMPORT(string_length) int string_length(H s);
KW_IMPORT(string_one_byte) bool string_one_byte(H s);
KW_IMPORT(string_utf8_length) int string_utf8_length(H s);
KW_IMPORT(string_write) int string_write(H s, void* to, int start, int length, int width);
KW_IMPORT(string_write_utf8) int string_write_utf8(H s, char* to, int capacity, size_t* read);
KW_IMPORT(buffer_new) H buffer_new(size_t size);
KW_IMPORT(buffer_copy_out) H buffer_copy_out(const void* p, size_t size);
KW_IMPORT(buffer_shared) H buffer_shared(const void* p, size_t size, void* holder);
KW_IMPORT(buffer_length) size_t buffer_length(H b);
KW_IMPORT(buffer_read) void buffer_read(H b, size_t offset, void* to, size_t n);
KW_IMPORT(buffer_write) void buffer_write(H b, size_t offset, const void* from, size_t n);
KW_IMPORT(buffer_detach) void buffer_detach(H b);
KW_IMPORT(buffer_detached) bool buffer_detached(H b);
KW_IMPORT(view_new) H view_new(H b, size_t offset, size_t length, int kind);
KW_IMPORT(view_buffer) H view_buffer(H v);
KW_IMPORT(view_offset) size_t view_offset(H v);
KW_IMPORT(global_new) H global_new(H v);
KW_IMPORT(global_free) void global_free(H g);
KW_IMPORT(global_weak) void global_weak(H g, void* parameter, const void* callback);
KW_IMPORT(global_strong) void* global_strong(H g);
KW_IMPORT(global_is_weak) bool global_is_weak(H g);
KW_IMPORT(local) H local(H v);
KW_IMPORT(assign) void assign(H to, H v);  // the value a function returns, which outlives the scope it is set in
KW_IMPORT(assign_number) void assign_number(H to, double v);
KW_IMPORT(scope_open) uint32_t scope_open();
KW_IMPORT(scope_close) void scope_close(uint32_t top);
KW_IMPORT(slot_new) H slot_new();
KW_IMPORT(slot_set) void slot_set(H slot, H v);
KW_IMPORT(throw_value) void throw_value(H v);
KW_IMPORT(caught) H caught();
KW_IMPORT(clear_caught) void clear_caught();
KW_IMPORT(try_begin) void try_begin();
KW_IMPORT(try_end) void try_end(bool rethrown);
KW_IMPORT(uncaught) void uncaught(H v);
KW_IMPORT(make_error) H make_error(int kind, H message);
KW_IMPORT(resolver_settle) void resolver_settle(H r, H v, bool ok);
KW_IMPORT(resolver_promise) H resolver_promise(H r);
KW_IMPORT(json) H json(H v);
KW_IMPORT(regexp) H regexp(H pattern, int flags);
KW_IMPORT(regexp_exec) H regexp_exec(H r, H s);
KW_IMPORT(map_set) void map_set(H map, H k, H v);
KW_IMPORT(set_add) void set_add(H set, H v);
KW_IMPORT(map_size) int map_size(H map);
KW_IMPORT(map_array) H map_array(H map);
KW_IMPORT(microtasks) void microtasks();
enum ErrorKind { eError, eTypeError, eRangeError, eReferenceError, eSyntaxError };
/** Memory to read a buffer's contents from until the outermost call into the module returns. */
void* Borrow(size_t size);
/** Memory that was lent since Mark(), and `store`, owned by one that keeps them. */
size_t Mark();
}  // namespace kw
namespace v8 { class BackingStore; class Value; template <class T> class Local; }
namespace kw {
std::unique_ptr<v8::BackingStore> Take(size_t mark, std::unique_ptr<v8::BackingStore> store);
/** Memory in place of a buffer of JavaScript's for longer than a call: PinnedRead() copies what was put there. */
char* Pin(v8::Local<v8::Value> view);
void PinnedRead(char* p, size_t n);
void Unpin(char* p);
}  // namespace kw

namespace v8 {
using kw::H;
class Isolate; class Context; class Value; class Object; class String; class Name; class Function; class Array; class ArrayBuffer; class BackingStore; class FunctionTemplate; class ObjectTemplate; class Signature; class Primitive; class Private; class Data; class Message; class StackTrace; class Promise; class Uint32; class Int32; class Number; class Boolean; class Symbol; class BigInt; class Integer;
template <class T> class Local; template <class T> class MaybeLocal; template <class T> class PersistentBase; template <class T> class Global; template <class T> class FunctionCallbackInfo; template <class T> class PropertyCallbackInfo;
template <class T> inline H Id(const T* p) { return static_cast<H>(reinterpret_cast<uintptr_t>(p)); }
template <class T> inline T* Ptr(H h) { return reinterpret_cast<T*>(static_cast<uintptr_t>(h)); }

template <class T> class Local {
 public:
	Local() : h_(0) {}
	template <class S, class = std::enable_if_t<std::is_base_of_v<T, S>>> Local(Local<S> o) : h_(o.id()) {}
	static Local Of(H h) { Local l; l.h_ = h; return l; }
	bool IsEmpty() const { return !h_; }
	void Clear() { h_ = 0; }
	T* operator->() const { return Ptr<T>(h_); }
	T* operator*() const { return Ptr<T>(h_); }
	H id() const { return h_; }
	template <class S> static Local Cast(Local<S> o) { return Of(o.id()); }
	template <class S> Local<S> As() const { return Local<S>::Of(h_); }
	static Local New(Isolate*, Local o) { return o.IsEmpty() ? o : Of(kw::local(o.h_)); }
	static Local New(Isolate*, const PersistentBase<T>& o);
	template <class S> bool operator==(const Local<S>& o) const { return h_ == o.id() || (h_ && o.id() && kw::equals(h_, o.id(), 0)); }
	template <class S> bool operator!=(const Local<S>& o) const { return !(*this == o); }
	template <class S> bool operator==(const PersistentBase<S>& o) const { return h_ == o.id() || (h_ && o.id() && kw::equals(h_, o.id(), 0)); }
 private:
	H h_;
};
static_assert(sizeof(Local<Value>) == 4);

struct Nothing_t {};
template <class T> class Maybe {
 public:
	Maybe() = default;
	explicit Maybe(T v) : v_(std::move(v)), has_(true) {}
	bool IsNothing() const { return !has_; }
	bool IsJust() const { return has_; }
	T ToChecked() const& { if (!has_) abort(); return v_; }
	T FromJust() const& { return ToChecked(); }
	T FromJust() && { if (!has_) abort(); return std::move(v_); }
	void Check() const { if (!has_) abort(); }
	bool To(T* out) const& { if (has_) *out = v_; return has_; }
	bool MoveTo(T* out) && { if (has_) *out = std::move(v_); return has_; }
	T FromMaybe(const T& d) const& { return has_ ? v_ : d; }
	bool operator==(const Maybe& o) const { return has_ == o.has_ && (!has_ || v_ == o.v_); }
 private:
	T v_{}; bool has_ = false;
};
template <> class Maybe<void> {
 public:
	Maybe() = default;
	explicit Maybe(bool has) : has_(has) {}
	bool IsNothing() const { return !has_; }
	bool IsJust() const { return has_; }
	void Check() const { if (!has_) abort(); }
 private:
	bool has_ = false;
};
template <class T> inline Maybe<T> Nothing() { return Maybe<T>(); }
template <class T> inline Maybe<std::decay_t<T>> Just(T&& v) { return Maybe<std::decay_t<T>>(std::forward<T>(v)); }
inline Maybe<void> JustVoid() { return Maybe<void>(true); }

template <class T> class MaybeLocal {
 public:
	MaybeLocal() = default;
	template <class S, class = std::enable_if_t<std::is_base_of_v<T, S>>> MaybeLocal(Local<S> o) : l_(o) {}
	template <class S, class = std::enable_if_t<std::is_base_of_v<T, S>>> MaybeLocal(MaybeLocal<S> o) : l_(o.FromMaybe(Local<S>())) {}
	bool IsEmpty() const { return l_.IsEmpty(); }
	template <class S> bool ToLocal(Local<S>* out) const { *out = l_; return !l_.IsEmpty(); }
	Local<T> ToLocalChecked() { if (l_.IsEmpty()) abort(); return l_; }
	template <class S> Local<S> FromMaybe(Local<S> d) const { return l_.IsEmpty() ? d : Local<S>(l_); }
	template <class S> MaybeLocal<S> As() const { return MaybeLocal<S>(l_.template As<S>()); }
	static MaybeLocal Of(H h) { return MaybeLocal(Local<T>::Of(h)); }
 private:
	Local<T> l_;
};

enum class WeakCallbackType { kParameter, kInternalFields, kFinalizer };
template <class P> class WeakCallbackInfo {
 public:
	using Callback = void (*)(const WeakCallbackInfo<P>&);
	WeakCallbackInfo(P* p) : p_(p) {}
	P* GetParameter() const { return p_; }
	Isolate* GetIsolate() const;
	void SetSecondPassCallback(Callback cb) const { cb(*this); }
 private:
	P* p_;
};
template <class T> class PersistentBase {
 public:
	bool IsEmpty() const { return !g_; }
	void Reset() { if (g_) kw::global_free(g_); g_ = 0; }
	template <class S> void Reset(Isolate*, const Local<S>& o) { Reset(); if (!o.IsEmpty()) g_ = kw::global_new(o.id()); }
	template <class S> void Reset(Isolate*, const PersistentBase<S>& o) { Reset(); if (!o.IsEmpty()) g_ = kw::global_new(o.id()); }
	Local<T> Get(Isolate*) const { return g_ ? Local<T>::Of(kw::local(g_)) : Local<T>(); }
	template <class P> void SetWeak(P* p, typename WeakCallbackInfo<P>::Callback cb, WeakCallbackType) { kw::global_weak(g_, p, reinterpret_cast<const void*>(cb)); }
	void SetWeak() { kw::global_weak(g_, nullptr, nullptr); }
	template <class P = void> P* ClearWeak() { return static_cast<P*>(kw::global_strong(g_)); }
	bool IsWeak() const { return g_ && kw::global_is_weak(g_); }
	void SetWrapperClassId(uint16_t) {}
	void AnnotateStrongRetainer(const char*) {}
	H id() const { return g_; }
	template <class S> bool operator==(const PersistentBase<S>& o) const { return g_ == o.id() || (g_ && o.id() && kw::equals(g_, o.id(), 0)); }
	template <class S> bool operator==(const Local<S>& o) const { return o == *this; }
 protected:
	H g_ = 0;
};
template <class T> class Global : public PersistentBase<T> {
 public:
	Global() = default;
	template <class S> Global(Isolate* i, Local<S> o) { this->Reset(i, o); }
	template <class S> Global(Isolate* i, const PersistentBase<S>& o) { this->Reset(i, o); }
	Global(Global&& o) { this->g_ = o.g_; o.g_ = 0; }
	~Global() { this->Reset(); }
	Global& operator=(Global&& o) { if (this != &o) { this->Reset(); this->g_ = o.g_; o.g_ = 0; } return *this; }
	Global(const Global&) = delete; void operator=(const Global&) = delete;
	Global Pass() { return static_cast<Global&&>(*this); }
};
template <class T> struct NonCopyablePersistentTraits {};
template <class T> struct CopyablePersistentTraits {};
template <class T, class M = NonCopyablePersistentTraits<T>> class Persistent : public PersistentBase<T> {
 public:
	Persistent() = default;
	template <class S> Persistent(Isolate* i, Local<S> o) { this->Reset(i, o); }
};
template <class T> class Eternal {
 public:
	Eternal() = default;
	template <class S> Eternal(Isolate*, Local<S> o) { h_ = kw::global_new(o.id()); }
	template <class S> void Set(Isolate*, Local<S> o) { h_ = kw::global_new(o.id()); }
	Local<T> Get(Isolate*) const { return Local<T>::Of(kw::local(h_)); }
	bool IsEmpty() const { return !h_; }
 private:
	H h_ = 0;
};
template <class T> class TracedReference : public PersistentBase<T> {};
template <class T> Local<T> Local<T>::New(Isolate*, const PersistentBase<T>& o) { return o.IsEmpty() ? Local<T>() : Of(kw::local(o.id())); }

class HandleScope {
 public:
	explicit HandleScope(Isolate*) : top_(kw::scope_open()) {}
	~HandleScope() { kw::scope_close(top_); }
	HandleScope(const HandleScope&) = delete;
 protected:
	uint32_t top_;
};
struct EscapeSlot { H slot = kw::slot_new(); };
class EscapableHandleScopeBase : private EscapeSlot, public HandleScope {
 public:
	explicit EscapableHandleScopeBase(Isolate* i) : HandleScope(i) {}
	H EscapeId(H h) { if (!h) return 0; kw::slot_set(slot, h); return slot; }
};
class EscapableHandleScope : public EscapableHandleScopeBase {
 public:
	using EscapableHandleScopeBase::EscapableHandleScopeBase;
	template <class T> Local<T> Escape(Local<T> v) { return Local<T>::Of(EscapeId(v.id())); }
	template <class T> MaybeLocal<T> EscapeMaybe(MaybeLocal<T> v) { return Escape(v.FromMaybe(Local<T>())); }
};
class SealHandleScope { public: explicit SealHandleScope(Isolate*) {} };

enum PropertyAttribute { None = 0, ReadOnly = 1, DontEnum = 2, DontDelete = 4 };
enum class ConstructorBehavior { kThrow, kAllow };
enum class SideEffectType { kHasSideEffect, kHasNoSideEffect, kHasSideEffectToReceiver };
enum class NewStringType { kNormal, kInternalized };
enum class IntegrityLevel { kFrozen, kSealed };
enum class StateTag : uint16_t { JS, GC, PARSER, BYTECODE_COMPILER, COMPILER, OTHER, EXTERNAL, ATOMICS_WAIT, IDLE, LOGGING };
enum class PromiseHookType { kInit, kResolve, kBefore, kAfter };
using FunctionCallback = void (*)(const FunctionCallbackInfo<Value>&);
struct CFunction { CFunction() = default; template <class... A> static CFunction Make(A&&...) { return {}; } template <class... A> CFunction(A&&...) {} };
struct CFunctionInfo {}; struct FastApiCallbackOptions { Isolate* isolate; Local<Value>* data; }; struct FastOneByteString { const char* data; uint32_t length; };
template <class T> struct MemorySpan {
	T* p = nullptr; size_t n = 0;
	MemorySpan() = default; MemorySpan(T* p, size_t n) : p(p), n(n) {}
	template <size_t N> MemorySpan(T (&a)[N]) : p(a), n(N) {}
	template <size_t N> MemorySpan(const std::array<std::remove_const_t<T>, N>& a) : p(a.data()), n(N) {}
	template <size_t N> MemorySpan(std::array<std::remove_const_t<T>, N>& a) : p(a.data()), n(N) {}
	T* data() const { return p; } size_t size() const { return n; } T& operator[](size_t i) const { return p[i]; } T* begin() const { return p; } T* end() const { return p + n; }
};

class Data {
 public:
	bool IsValue() const { return !kw::is(Id(this), kw::kPrivate); }
	bool IsPrivate() const { return kw::is(Id(this), kw::kPrivate); }
};
class Private : public Data {
 public:
	static Local<Private> New(Isolate*, Local<String> name = Local<String>()) { return Local<Private>::Of(kw::private_symbol(name.id())); }
	Local<Value> Name() const { return Local<Value>::Of(Id(this)); }
	static Private* Cast(Data* d) { return static_cast<Private*>(d); }
};
class Value : public Data {
 public:
#define KW_IS(name) bool Is##name() const { return kw::is(Id(this), kw::k##name); }
	KW_IS(Undefined) KW_IS(Null) KW_IS(True) KW_IS(False) KW_IS(Boolean) KW_IS(String) KW_IS(Symbol) KW_IS(Name) KW_IS(Number) KW_IS(Int32) KW_IS(Uint32) KW_IS(BigInt) KW_IS(Object) KW_IS(Function) KW_IS(Array) KW_IS(ArrayBuffer) KW_IS(SharedArrayBuffer)
	KW_IS(ArrayBufferView) KW_IS(TypedArray) KW_IS(Uint8Array) KW_IS(Uint32Array) KW_IS(Int32Array) KW_IS(Float64Array) KW_IS(BigInt64Array) KW_IS(BigUint64Array) KW_IS(DataView) KW_IS(Promise) KW_IS(Map) KW_IS(Set) KW_IS(Date) KW_IS(RegExp) KW_IS(NativeError) KW_IS(External) KW_IS(Proxy) KW_IS(ModuleNamespaceObject)
#undef KW_IS
	bool IsNullOrUndefined() const { return IsUndefined() || IsNull(); }
	bool BooleanValue(Isolate*) const { return kw::is(kw::coerce(Id(this), kw::kBoolean), kw::kTrue); }
	Maybe<double> NumberValue(Local<Context>) const { H n = kw::coerce(Id(this), kw::kNumber); return n ? Just(kw::to_number(n)) : Nothing<double>(); }
	Maybe<int64_t> IntegerValue(Local<Context> c) const { double d; if (!NumberValue(c).To(&d)) return Nothing<int64_t>(); return Just<int64_t>(d != d ? 0 : static_cast<int64_t>(d)); }
	Maybe<uint32_t> Uint32Value(Local<Context>) const { H n = kw::coerce(Id(this), kw::kUint32); return n ? Just(static_cast<uint32_t>(kw::to_number(n))) : Nothing<uint32_t>(); }
	Maybe<int32_t> Int32Value(Local<Context>) const { H n = kw::coerce(Id(this), kw::kInt32); return n ? Just(static_cast<int32_t>(kw::to_number(n))) : Nothing<int32_t>(); }
	MaybeLocal<String> ToString(Local<Context>) const { return MaybeLocal<String>::Of(kw::coerce(Id(this), kw::kString)); }
	MaybeLocal<String> ToDetailString(Local<Context>) const { return MaybeLocal<String>::Of(kw::coerce(Id(this), kw::kString)); }
	MaybeLocal<Object> ToObject(Local<Context>) const { return MaybeLocal<Object>::Of(kw::coerce(Id(this), kw::kObject)); }
	MaybeLocal<Number> ToNumber(Local<Context>) const { return MaybeLocal<Number>::Of(kw::coerce(Id(this), kw::kNumber)); }
	MaybeLocal<Integer> ToInteger(Local<Context>) const { return MaybeLocal<Integer>::Of(kw::coerce(Id(this), kw::kNumber)); }
	MaybeLocal<Uint32> ToUint32(Local<Context>) const { return MaybeLocal<Uint32>::Of(kw::coerce(Id(this), kw::kUint32)); }
	MaybeLocal<Int32> ToInt32(Local<Context>) const { return MaybeLocal<Int32>::Of(kw::coerce(Id(this), kw::kInt32)); }
	Local<Boolean> ToBoolean(Isolate*) const { return Local<Boolean>::Of(kw::coerce(Id(this), kw::kBoolean)); }
	bool StrictEquals(Local<Value> o) const { return kw::equals(Id(this), o.id(), 0); }
	bool SameValue(Local<Value> o) const { return kw::equals(Id(this), o.id(), 1); }
	Maybe<bool> Equals(Local<Context>, Local<Value> o) const { return Just(kw::equals(Id(this), o.id(), 2)); }
	Local<String> TypeOf(Isolate*);
	template <class T> static T* Cast(T* v) { return v; }
	static Value* Cast(Data* v) { return static_cast<Value*>(v); }
};
#define KW_CAST(T) static T* Cast(class v8::Value* v) { return static_cast<T*>(v); } static T* Cast(class v8::Data* v) { return static_cast<T*>(v); }
class Primitive : public Value {};
class Boolean : public Primitive { public: KW_CAST(Boolean) bool Value() const { return kw::is(Id(this), kw::kTrue); } static Local<Boolean> New(Isolate*, bool v) { return Local<Boolean>::Of(kw::make(v ? kw::mTrue : kw::mFalse)); } };
inline Local<Primitive> Undefined(Isolate*) { return Local<Primitive>::Of(kw::make(kw::mUndefined)); }
inline Local<Primitive> Null(Isolate*) { return Local<Primitive>::Of(kw::make(kw::mNull)); }
inline Local<Boolean> True(Isolate* i) { return Boolean::New(i, true); }
inline Local<Boolean> False(Isolate* i) { return Boolean::New(i, false); }
class Number : public Primitive { public: KW_CAST(Number) double Value() const { return kw::to_number(Id(this)); } static Local<Number> New(Isolate*, double v) { return Local<Number>::Of(kw::number(v)); } };
class Integer : public Number { public: KW_CAST(Integer) int64_t Value() const { return static_cast<int64_t>(kw::to_number(Id(this))); } static Local<Integer> New(Isolate*, int32_t v) { return Local<Integer>::Of(kw::number(v)); } static Local<Integer> NewFromUnsigned(Isolate*, uint32_t v) { return Local<Integer>::Of(kw::number(v)); } };
class Int32 : public Integer { public: KW_CAST(Int32) int32_t Value() const { return static_cast<int32_t>(kw::to_number(Id(this))); } static Local<Int32> New(Isolate*, int32_t v) { return Local<Int32>::Of(kw::number(v)); } };
class Uint32 : public Integer { public: KW_CAST(Uint32) uint32_t Value() const { return static_cast<uint32_t>(kw::to_number(Id(this))); } static Local<Uint32> New(Isolate*, uint32_t v) { return Local<Uint32>::Of(kw::number(v)); } static Local<Uint32> NewFromUnsigned(Isolate*, uint32_t v) { return Local<Uint32>::Of(kw::number(v)); } };
class BigInt : public Primitive {
 public:
	KW_CAST(BigInt)
	static Local<BigInt> New(Isolate*, int64_t v) { return Local<BigInt>::Of(kw::bigint(v, false)); }
	static Local<BigInt> NewFromUnsigned(Isolate*, uint64_t v) { return Local<BigInt>::Of(kw::bigint(static_cast<int64_t>(v), true)); }
	int64_t Int64Value(bool* lossless = nullptr) const { return kw::to_bigint(Id(this), lossless); }
	uint64_t Uint64Value(bool* lossless = nullptr) const { return static_cast<uint64_t>(kw::to_bigint(Id(this), lossless)); }
};
class Name : public Primitive { public: KW_CAST(Name) int GetIdentityHash() { return 1; } };
class Symbol : public Name {
 public:
	KW_CAST(Symbol)
	static Local<Symbol> New(Isolate*, Local<String> d = Local<String>()) { return Local<Symbol>::Of(kw::symbol(d.id(), false)); }
	static Local<Symbol> For(Isolate*, Local<String> d) { return Local<Symbol>::Of(kw::symbol(d.id(), true)); }
	static Local<Symbol> GetToStringTag(Isolate*) { return Known("toStringTag"); }
	static Local<Symbol> GetIterator(Isolate*) { return Known("iterator"); }
	static Local<Symbol> GetAsyncIterator(Isolate*) { return Known("asyncIterator"); }
	static Local<Symbol> GetDispose(Isolate*) { return Known("dispose"); }
	static Local<Symbol> GetAsyncDispose(Isolate*) { return Known("asyncDispose"); }
 private:
	static Local<Symbol> Known(const char* n) { return Local<Symbol>::Of(kw::well_known(n, strlen(n))); }
};
class String : public Name {
 public:
	KW_CAST(String)
	static constexpr int kMaxLength = (1 << 29) - 24;
	enum Encoding { UNKNOWN_ENCODING = 1, TWO_BYTE_ENCODING = 0, ONE_BYTE_ENCODING = 8 };
	struct WriteFlags { enum { kNone = 0, kNullTerminate = 1, kReplaceInvalidUtf8 = 2 }; };
	enum WriteOptions { NO_OPTIONS = 0, HINT_MANY_WRITES_EXPECTED = 1, NO_NULL_TERMINATION = 2, PRESERVE_ONE_BYTE_NULL = 4, REPLACE_INVALID_UTF8 = 8 };
	int Length() const { return kw::string_length(Id(this)); }
	bool IsOneByte() const { return kw::string_one_byte(Id(this)); }
	bool ContainsOnlyOneByte() const { return IsOneByte(); }
	bool IsExternalOneByte() const { return false; }
	bool IsExternalTwoByte() const { return false; }
	bool IsExternal() const { return false; }
	int Utf8Length(Isolate*) const { return kw::string_utf8_length(Id(this)); }
	size_t Utf8LengthV2(Isolate*) const { return kw::string_utf8_length(Id(this)); }
	void WriteV2(Isolate*, uint32_t offset, uint32_t length, uint16_t* to, int flags = 0) const { int n = kw::string_write(Id(this), to, offset, length, 2); if (flags & 1) to[n] = 0; }
	void WriteOneByteV2(Isolate*, uint32_t offset, uint32_t length, uint8_t* to, int flags = 0) const { int n = kw::string_write(Id(this), to, offset, length, 1); if (flags & 1) to[n] = 0; }
	size_t WriteUtf8V2(Isolate*, char* to, size_t capacity, int flags = 0, size_t* read = nullptr) const {
		bool z = flags & 1; if (z && !capacity) return 0;
		size_t n = kw::string_write_utf8(Id(this), to, capacity - z, read); if (z) to[n++] = 0; return n;
	}
	static Local<String> Empty(Isolate*) { return Local<String>::Of(kw::make(kw::mEmptyString)); }
	static MaybeLocal<String> NewFromUtf8(Isolate*, const char* s, NewStringType = NewStringType::kNormal, int n = -1) { return MaybeLocal<String>::Of(kw::utf8(s, n < 0 ? strlen(s) : n)); }
	template <int N> static Local<String> NewFromUtf8Literal(Isolate*, const char (&s)[N], NewStringType = NewStringType::kNormal) { return Local<String>::Of(kw::utf8(s, N - 1)); }
	static MaybeLocal<String> NewFromOneByte(Isolate*, const uint8_t* s, NewStringType = NewStringType::kNormal, int n = -1) { return MaybeLocal<String>::Of(kw::latin1(s, n < 0 ? strlen(reinterpret_cast<const char*>(s)) : n)); }
	static MaybeLocal<String> NewFromTwoByte(Isolate*, const uint16_t* s, NewStringType = NewStringType::kNormal, int n = -1) { if (n < 0) for (n = 0; s[n]; n++) {} return MaybeLocal<String>::Of(kw::utf16(s, n)); }
	static Local<String> Concat(Isolate*, Local<String> a, Local<String> b) { std::u16string s(a->Length() + b->Length(), 0); kw::string_write(a.id(), s.data(), 0, a->Length(), 2); kw::string_write(b.id(), s.data() + a->Length(), 0, b->Length(), 2); return Local<String>::Of(kw::utf16(reinterpret_cast<uint16_t*>(s.data()), s.size())); }
	class ExternalStringResourceBase { public: virtual ~ExternalStringResourceBase() = default; virtual void Dispose() { delete this; } virtual bool IsCacheable() const { return true; } };
	class ExternalOneByteStringResource : public ExternalStringResourceBase { public: virtual const char* data() const = 0; virtual size_t length() const = 0; };
	class ExternalStringResource : public ExternalStringResourceBase { public: virtual const uint16_t* data() const = 0; virtual size_t length() const = 0; };
	// Copied at once: the engine has no strings in the module's memory.
	static MaybeLocal<String> NewExternalOneByte(Isolate* i, ExternalOneByteStringResource* r) { auto s = NewFromOneByte(i, reinterpret_cast<const uint8_t*>(r->data()), NewStringType::kNormal, r->length()); r->Dispose(); return s; }
	static MaybeLocal<String> NewExternalTwoByte(Isolate* i, ExternalStringResource* r) { auto s = NewFromTwoByte(i, r->data(), NewStringType::kNormal, r->length()); r->Dispose(); return s; }
	class Utf8Value {
	 public:
		Utf8Value(Isolate*, Local<v8::Value> v) { H s = v.IsEmpty() ? 0 : kw::coerce(v.id(), kw::kString); if (s) { s_.resize(kw::string_utf8_length(s)); kw::string_write_utf8(s, s_.data(), s_.size(), nullptr); ok_ = true; } }
		const char* operator*() const { return ok_ ? s_.c_str() : nullptr; } char* operator*() { return ok_ ? s_.data() : nullptr; } int length() const { return s_.size(); }
	 private: std::string s_; bool ok_ = false;
	};
	class Value {
	 public:
		Value(Isolate*, Local<v8::Value> v) { H s = kw::coerce(v.id(), kw::kString); if (s) { s_.resize(kw::string_length(s)); kw::string_write(s, s_.data(), 0, s_.size(), 2); } }
		const uint16_t* operator*() const { return reinterpret_cast<const uint16_t*>(s_.data()); } uint16_t* operator*() { return reinterpret_cast<uint16_t*>(s_.data()); } int length() const { return s_.size(); }
	 private: std::u16string s_;
	};
	class ValueView {
	 public:
		ValueView(Isolate*, Local<v8::String> s) : one_(s->IsOneByte()), n_(s->Length()), p_(malloc((one_ ? 1 : 2) * n_ + 2)) { kw::string_write(s.id(), p_, 0, n_, one_ ? 1 : 2); }
		~ValueView() { free(p_); }
		ValueView(const ValueView&) = delete;
		const uint8_t* data8() const { return static_cast<uint8_t*>(p_); } const uint16_t* data16() const { return static_cast<uint16_t*>(p_); } uint32_t length() const { return n_; } bool is_one_byte() const { return one_; }
	 private: bool one_; uint32_t n_; void* p_;
	};
};
class External : public Value { public: KW_CAST(External) static Local<External> New(Isolate*, void* p, uint16_t = 0) { return Local<External>::Of(kw::external(p)); } void* Value(uint16_t = 0) const { return kw::external_value(Id(this)); } };

class Object : public Value {
 public:
	KW_CAST(Object)
	static Local<Object> New(Isolate*) { return Local<Object>::Of(kw::make(kw::mObject)); }
	static Local<Object> New(Isolate*, Local<v8::Value> proto, Local<Name>* names, Local<v8::Value>* values, size_t n) { return Local<Object>::Of(kw::object_of(proto.id(), reinterpret_cast<H*>(names), reinterpret_cast<H*>(values), n)); }
	static Maybe<bool> M(int r) { return r < 0 ? Nothing<bool>() : Just(r != 0); }
	Maybe<bool> Set(Local<Context>, Local<v8::Value> k, Local<v8::Value> v) { return M(kw::set(Id(this), k.id(), v.id())); }
	Maybe<bool> Set(Local<Context>, uint32_t i, Local<v8::Value> v) { return M(kw::set_index(Id(this), i, v.id())); }
	Maybe<bool> CreateDataProperty(Local<Context>, Local<Name> k, Local<v8::Value> v) { return M(kw::define(Id(this), k.id(), v.id(), None)); }
	Maybe<bool> CreateDataProperty(Local<Context>, uint32_t i, Local<v8::Value> v) { return M(kw::set_index(Id(this), i, v.id())); }
	Maybe<bool> DefineOwnProperty(Local<Context>, Local<Name> k, Local<v8::Value> v, PropertyAttribute a = None) { return M(kw::define(Id(this), k.id(), v.id(), a)); }
	MaybeLocal<v8::Value> Get(Local<Context>, Local<v8::Value> k) { return MaybeLocal<v8::Value>::Of(kw::get(Id(this), k.id())); }
	MaybeLocal<v8::Value> Get(Local<Context>, uint32_t i) { return MaybeLocal<v8::Value>::Of(kw::get_index(Id(this), i)); }
	Maybe<bool> Has(Local<Context>, Local<v8::Value> k) { return M(kw::has(Id(this), k.id(), false)); }
	Maybe<bool> HasOwnProperty(Local<Context>, Local<Name> k) { return M(kw::has(Id(this), k.id(), true)); }
	Maybe<bool> Delete(Local<Context>, Local<v8::Value> k) { return M(kw::remove(Id(this), k.id())); }
	MaybeLocal<Array> GetOwnPropertyNames(Local<Context>) { return MaybeLocal<Array>::Of(kw::own_names(Id(this))); }
	MaybeLocal<Array> GetPropertyNames(Local<Context>) { return MaybeLocal<Array>::Of(kw::own_names(Id(this))); }
	void SetAccessorProperty(Local<Name> k, Local<Function> g, Local<Function> s = Local<Function>(), PropertyAttribute a = None);
	Maybe<bool> SetPrivate(Local<Context>, Local<Private> k, Local<v8::Value> v) { return M(kw::define(Id(this), k.id(), v.id(), DontEnum)); }
	MaybeLocal<v8::Value> GetPrivate(Local<Context>, Local<Private> k) { return MaybeLocal<v8::Value>::Of(kw::get(Id(this), k.id())); }
	Maybe<bool> HasPrivate(Local<Context>, Local<Private> k) { return M(kw::has(Id(this), k.id(), true)); }
	Maybe<bool> SetPrototypeV2(Local<Context>, Local<v8::Value> p) { return M(kw::set_proto(Id(this), p.id())); }
	Maybe<bool> SetPrototype(Local<Context>, Local<v8::Value> p) { return M(kw::set_proto(Id(this), p.id())); }
	Local<String> GetConstructorName() { return Local<String>::Of(kw::class_name(Id(this))); }
	int InternalFieldCount() const { return kw::fields_count(Id(this)); }
	Local<Data> GetInternalField(int i) { return Local<Data>::Of(kw::field_get(Id(this), i)); }
	void SetInternalField(int i, Local<Data> v) { kw::field_set(Id(this), i, v.id()); }
	void* GetAlignedPointerFromInternalField(int i, uint16_t = 0) { return kw::field_pointer(Id(this), i); }
	void* GetAlignedPointerFromInternalField(Isolate*, int i, uint16_t = 0) { return kw::field_pointer(Id(this), i); }
	void SetAlignedPointerInInternalField(int i, void* p, uint16_t = 0) { kw::field_set_pointer(Id(this), i, p); }
	Local<Context> GetCreationContextChecked();
	MaybeLocal<Context> GetCreationContext();
	Isolate* GetIsolate();
	Maybe<bool> SetIntegrityLevel(Local<Context>, IntegrityLevel) { return Just(true); }
};
class Array : public Object {
 public:
	KW_CAST(Array)
	enum class CallbackResult { kException, kBreak, kContinue };
	using IterationCallback = CallbackResult (*)(uint32_t, Local<v8::Value>, void*);
	uint32_t Length() const { return kw::array_length(Id(this)); }
	static Local<Array> New(Isolate*, int = 0) { return Local<Array>::Of(kw::make(kw::mArray)); }
	static Local<Array> New(Isolate*, Local<v8::Value>* v, size_t n) { return Local<Array>::Of(kw::array_of(reinterpret_cast<H*>(v), n)); }
	static MaybeLocal<Array> New(Local<Context>, size_t n, std::function<MaybeLocal<v8::Value>()> next) {
		H a = kw::make(kw::mArray);
		for (size_t i = 0; i < n; i++) { Local<v8::Value> v; if (!next().ToLocal(&v)) return {}; kw::set_index(a, i, v.id()); }
		return Local<Array>::Of(a);
	}
	Maybe<void> Iterate(Local<Context> c, IterationCallback cb, void* data) {
		for (uint32_t i = 0, n = Length(); i < n; i++) { H v = kw::get_index(Id(this), i); if (!v) return Nothing<void>(); auto r = cb(i, Local<v8::Value>::Of(v), data); if (r == CallbackResult::kException) return Nothing<void>(); if (r == CallbackResult::kBreak) break; }
		return JustVoid();
	}
};
class Map : public Object { public: KW_CAST(Map) static Local<Map> New(Isolate*) { return Local<Map>::Of(kw::make(kw::mMap)); } MaybeLocal<Map> Set(Local<Context>, Local<v8::Value> k, Local<v8::Value> v) { kw::map_set(Id(this), k.id(), v.id()); return Local<Map>::Of(Id(this)); } size_t Size() const { return kw::map_size(Id(this)); } Local<Array> AsArray() const { return Local<Array>::Of(kw::map_array(Id(this))); } };
class Set : public Object { public: KW_CAST(Set) static Local<Set> New(Isolate*) { return Local<Set>::Of(kw::make(kw::mSet)); } MaybeLocal<Set> Add(Local<Context>, Local<v8::Value> v) { kw::set_add(Id(this), v.id()); return Local<Set>::Of(Id(this)); } };
class Date : public Object { public: static MaybeLocal<v8::Value> New(Local<Context>, double t) { return MaybeLocal<v8::Value>::Of(kw::date(t)); } }; class Proxy : public Object {};
class RegExp : public Object {
 public:
	KW_CAST(RegExp)
	enum Flags { kNone = 0, kGlobal = 1, kIgnoreCase = 2, kMultiline = 4, kSticky = 8, kUnicode = 16, kDotAll = 32, kLinear = 64, kHasIndices = 128, kUnicodeSets = 256 };
	static MaybeLocal<RegExp> New(Local<Context>, Local<String> pattern, Flags f) { return MaybeLocal<RegExp>::Of(kw::regexp(pattern.id(), f)); }
	MaybeLocal<Object> Exec(Local<Context>, Local<String> s) { return MaybeLocal<Object>::Of(kw::regexp_exec(Id(this), s.id())); }
};
class Promise : public Object {
 public:
	KW_CAST(Promise)
	class Resolver : public Object {
	 public:
		static MaybeLocal<Resolver> New(Local<Context>) { return MaybeLocal<Resolver>::Of(kw::make(kw::mResolver)); }
		Local<Promise> GetPromise() { return Local<Promise>::Of(kw::resolver_promise(Id(this))); }
		Maybe<bool> Resolve(Local<Context>, Local<v8::Value> v) { kw::resolver_settle(Id(this), v.id(), true); return Just(true); }
		Maybe<bool> Reject(Local<Context>, Local<v8::Value> v) { kw::resolver_settle(Id(this), v.id(), false); return Just(true); }
	};
};

enum class BackingStoreInitializationMode { kZeroInitialized, kUninitialized };
enum class BackingStoreOnFailureMode { kReturnNull, kOutOfMemory };
class BackingStore {
 public:
	using DeleterCallback = void (*)(void*, size_t, void*);
	BackingStore(void* p, size_t n, DeleterCallback d, void* data) : p_(p), n_(n), d_(d), data_(data) {}
	~BackingStore() { if (d_) d_(p_, n_, data_); }
	BackingStore(const BackingStore&) = delete;
	void* Data() const { return p_; }
	size_t ByteLength() const { return n_; }
	size_t MaxByteLength() const { return n_; }
	bool IsShared() const { return false; }
	bool IsResizableByUserJavaScript() const { return false; }
 private:
	void* p_; size_t n_; DeleterCallback d_; void* data_;
};
class ArrayBuffer : public Object {
 public:
	KW_CAST(ArrayBuffer)
	class Allocator { public: virtual ~Allocator() = default; virtual void* Allocate(size_t n) { return calloc(n, 1); } virtual void* AllocateUninitialized(size_t n) { return malloc(n); } virtual void Free(void* p, size_t) { free(p); } static Allocator* NewDefaultAllocator() { return new Allocator(); } };
	static Local<ArrayBuffer> New(Isolate*, size_t n, BackingStoreInitializationMode = BackingStoreInitializationMode::kZeroInitialized) { return Local<ArrayBuffer>::Of(kw::buffer_new(n)); }
	/** Shared by both sides: the module's memory, until JavaScript has let go of it too. */
	static Local<ArrayBuffer> New(Isolate*, const std::shared_ptr<BackingStore>& s) { return Local<ArrayBuffer>::Of(kw::buffer_shared(s->Data(), s->ByteLength(), new std::shared_ptr<BackingStore>(s))); }
	static Local<ArrayBuffer> New(Isolate*, std::unique_ptr<BackingStore> s) { return Local<ArrayBuffer>::Of(kw::buffer_copy_out(s->Data(), s->ByteLength())); }
	static Local<ArrayBuffer> CopyOf(const BackingStore& s) { return Local<ArrayBuffer>::Of(kw::buffer_copy_out(s.Data(), s.ByteLength())); }
	static std::unique_ptr<BackingStore> NewBackingStore(Isolate*, size_t n, BackingStoreInitializationMode m = BackingStoreInitializationMode::kZeroInitialized, BackingStoreOnFailureMode = BackingStoreOnFailureMode::kOutOfMemory) {
		void* p = m == BackingStoreInitializationMode::kUninitialized ? malloc(n ? n : 1) : calloc(n ? n : 1, 1);
		if (!p) return nullptr;
		return std::make_unique<BackingStore>(p, n, [](void* p, size_t, void*) { free(p); }, nullptr);
	}
	static std::unique_ptr<BackingStore> NewBackingStore(void* p, size_t n, BackingStore::DeleterCallback d, void* data) { return std::make_unique<BackingStore>(p, n, d, data); }
	/** One that is the module's memory (zeroed, and there for ever): a SharedArrayBuffer to JavaScript. */
	static Local<ArrayBuffer> Shared(void** p, size_t n) { *p = aligned_alloc(16, (n + 15) & ~15); memset(*p, 0, n); return Local<ArrayBuffer>::Of(kw::buffer_shared(*p, n, nullptr)); }
	size_t ByteLength() const { return kw::buffer_length(Id(this)); }
	void* Data() const { size_t n = ByteLength(); void* p = kw::Borrow(n); kw::buffer_read(Id(this), 0, p, n); return p; }
	/** For reading: what is written to it stays here. */
	std::shared_ptr<BackingStore> GetBackingStore() const { size_t n = ByteLength(); void* p = malloc(n ? n : 1); kw::buffer_read(Id(this), 0, p, n); return std::make_shared<BackingStore>(p, n, [](void* p, size_t, void*) { free(p); }, nullptr); }
	bool IsDetachable() const { return true; }
	bool WasDetached() const { return kw::buffer_detached(Id(this)); }
	Maybe<bool> Detach(Local<v8::Value>) { kw::buffer_detach(Id(this)); return Just(true); }
};
class SharedArrayBuffer : public Object { public: KW_CAST(SharedArrayBuffer) size_t ByteLength() const { return kw::buffer_length(Id(this)); } void* Data() const { size_t n = ByteLength(); void* p = kw::Borrow(n); kw::buffer_read(Id(this), 0, p, n); return p; } };
class ArrayBufferView : public Object {
 public:
	KW_CAST(ArrayBufferView)
	Local<ArrayBuffer> Buffer() { return Local<ArrayBuffer>::Of(kw::view_buffer(Id(this))); }
	size_t ByteOffset() const { return kw::view_offset(Id(this)); }
	size_t ByteLength() const { return kw::buffer_length(Id(this)); }
	std::shared_ptr<BackingStore> CopyOfContents() const { size_t n = ByteLength(); void* p = malloc(n ? n : 1); kw::buffer_read(Id(this), 0, p, n); return std::make_shared<BackingStore>(p, n, [](void* p, size_t, void*) { free(p); }, nullptr); }
	size_t CopyContents(void* to, size_t n) { size_t m = ByteLength(); if (n > m) n = m; kw::buffer_read(Id(this), 0, to, n); return n; }
	bool HasBuffer() const { return true; }
	/** The bytes of the view alone, for reading. */
	void* Contents() const { size_t n = ByteLength(); void* p = kw::Borrow(n); kw::buffer_read(Id(this), 0, p, n); return p; }
};
class TypedArray : public ArrayBufferView { public: static constexpr size_t kMaxLength = 0x7fffffff; KW_CAST(TypedArray) size_t Length(); };
class DataView : public ArrayBufferView { public: KW_CAST(DataView) static Local<DataView> New(Local<ArrayBuffer> b, size_t o, size_t n) { return Local<DataView>::Of(kw::view_new(b.id(), o, n, kw::kDataView)); } };
#define KW_TYPED(T, size) class T : public TypedArray { public: KW_CAST(T) static Local<T> New(Local<ArrayBuffer> b, size_t o, size_t n) { return Local<T>::Of(kw::view_new(b.id(), o, n, kw::k##T)); } static Local<T> New(Local<SharedArrayBuffer> b, size_t o, size_t n) { return Local<T>::Of(kw::view_new(b.id(), o, n, kw::k##T)); } size_t Length() const { return ByteLength() / size; } };
KW_TYPED(Int8Array, 1) KW_TYPED(Int16Array, 2) KW_TYPED(Uint16Array, 2) KW_TYPED(Float32Array, 4) KW_TYPED(Uint8Array, 1) KW_TYPED(Uint32Array, 4) KW_TYPED(Int32Array, 4) KW_TYPED(Float64Array, 8) KW_TYPED(BigInt64Array, 8) KW_TYPED(BigUint64Array, 8)

template <class T> class ReturnValue {
 public:
	/** The handle that `slot` has is the function's own. */
	explicit ReturnValue(H* slot) : r_(slot) {}
	template <class S> void Set(const Local<S> v) { kw::assign(*r_, v.IsEmpty() ? kw::make(kw::mUndefined) : v.id()); }
	template <class S> void Set(const PersistentBase<S>& v) { kw::assign(*r_, kw::local(v.id())); }
	template <class S> void SetNonEmpty(const Local<S> v) { kw::assign(*r_, v.id()); }
	void Set(bool v) { kw::assign(*r_, kw::make(v ? kw::mTrue : kw::mFalse)); }
	void Set(double v) { kw::assign_number(*r_, v); }
	void Set(int32_t v) { kw::assign_number(*r_, v); }
	void Set(uint32_t v) { kw::assign_number(*r_, v); }
	void Set(int64_t v) { kw::assign_number(*r_, static_cast<double>(v)); }
	void Set(uint64_t v) { kw::assign_number(*r_, static_cast<double>(v)); }
	void Set(long v) { kw::assign_number(*r_, static_cast<double>(v)); }
	void Set(unsigned long v) { kw::assign_number(*r_, static_cast<double>(v)); }
	void SetNull() { kw::assign(*r_, kw::make(kw::mNull)); }
	void SetUndefined() { kw::assign(*r_, kw::make(kw::mUndefined)); }
	void SetEmptyString() { kw::assign(*r_, kw::make(kw::mEmptyString)); }
	void SetFalse() { Set(false); }
	Isolate* GetIsolate() const;
 private:
	H* r_;
};
/** What glue.ts calls a function with: handles that follow one another. */
struct CallInfo { H first; int argc; H self, target, data; H result; };
template <class T> class FunctionCallbackInfo {
 public:
	explicit FunctionCallbackInfo(CallInfo* c) : c_(c) {}
	int Length() const { return c_->argc; }
	Local<Value> operator[](int i) const { return Local<Value>::Of(i < c_->argc ? c_->first + 2 * i : kw::make(kw::mUndefined)); }
	Local<Object> This() const { return Local<Object>::Of(c_->self); }
	Local<Object> Holder() const { return This(); }
	Local<Value> NewTarget() const { return Local<Value>::Of(c_->target); }
	bool IsConstructCall() const { return !kw::is(c_->target, kw::kUndefined); }
	Local<Value> Data() const { return Local<Value>::Of(c_->data ? c_->data : kw::make(kw::mUndefined)); }
	Isolate* GetIsolate() const;
	ReturnValue<T> GetReturnValue() const { return ReturnValue<T>(&c_->result); }
 private:
	CallInfo* c_;
};
class Function : public Object {
 public:
	KW_CAST(Function)
	static MaybeLocal<Function> New(Local<Context>, FunctionCallback cb, Local<v8::Value> data = Local<v8::Value>(), int length = 0, ConstructorBehavior = ConstructorBehavior::kAllow, SideEffectType = SideEffectType::kHasSideEffect) { return MaybeLocal<Function>::Of(kw::function(reinterpret_cast<const void*>(cb), data.id(), 0, length)); }
	MaybeLocal<v8::Value> Call(Local<Context>, Local<v8::Value> self, int n, Local<v8::Value>* v) { return MaybeLocal<v8::Value>::Of(kw::call(Id(this), self.id(), n, reinterpret_cast<H*>(v))); }
	MaybeLocal<v8::Value> Call(Isolate*, Local<Context>, Local<v8::Value> self, int n, Local<v8::Value>* v) { return MaybeLocal<v8::Value>::Of(kw::call(Id(this), self.id(), n, reinterpret_cast<H*>(v))); }
	MaybeLocal<Object> NewInstance(Local<Context>, int n = 0, Local<v8::Value>* v = nullptr) const { return MaybeLocal<Object>::Of(kw::construct(Id(this), n, reinterpret_cast<H*>(v))); }
	bool IsConstructor() const { return kw::is(Id(this), kw::kConstructor); }
	void SetName(Local<String> n) { kw::define(Id(this), kw::utf8("name", 4), n.id(), ReadOnly | DontEnum); }
};
inline void Object::SetAccessorProperty(Local<Name> k, Local<Function> g, Local<Function> s, PropertyAttribute a) { kw::define_accessor(Id(this), k.id(), g.id(), s.id(), a); }

class Template : public Data {
 public:
	void Set(Local<Name> k, Local<Data> v, PropertyAttribute a = None) { kw::template_set(Id(this), k.id(), v.id(), a); }
	void Set(Isolate* i, const char* k, Local<Data> v, PropertyAttribute a = None) { kw::template_set(Id(this), kw::utf8(k, strlen(k)), v.id(), a); }
	void SetAccessorProperty(Local<Name> k, Local<FunctionTemplate> g = Local<FunctionTemplate>(), Local<FunctionTemplate> s = Local<FunctionTemplate>(), PropertyAttribute a = None);
};
class Signature : public Data { public: static Local<Signature> New(Isolate*, Local<FunctionTemplate> t = Local<FunctionTemplate>()); };
class ObjectTemplate : public Template {
 public:
	static Local<ObjectTemplate> New(Isolate*, Local<FunctionTemplate> = Local<FunctionTemplate>()) { return Local<ObjectTemplate>::Of(kw::template_object()); }
	MaybeLocal<Object> NewInstance(Local<Context>) { return MaybeLocal<Object>::Of(kw::template_instance(Id(this))); }
	void SetInternalFieldCount(int n) { kw::template_fields(Id(this), n); }
	int InternalFieldCount() const { return 0; }
};
class FunctionTemplate : public Template {
 public:
	static Local<FunctionTemplate> New(Isolate*, FunctionCallback cb = nullptr, Local<Value> data = Local<Value>(), Local<Signature> s = Local<Signature>(), int length = 0, ConstructorBehavior = ConstructorBehavior::kAllow, SideEffectType = SideEffectType::kHasSideEffect, const CFunction* = nullptr, uint16_t = 0, uint16_t = 0, uint16_t = 0) { return Local<FunctionTemplate>::Of(kw::template_new(reinterpret_cast<const void*>(cb), data.id(), length, s.id())); }
	static Local<FunctionTemplate> NewWithCFunctionOverloads(Isolate* i, FunctionCallback cb = nullptr, Local<Value> data = Local<Value>(), Local<Signature> s = Local<Signature>(), int length = 0, ConstructorBehavior b = ConstructorBehavior::kAllow, SideEffectType e = SideEffectType::kHasSideEffect, const MemorySpan<const CFunction>& = {}) { return New(i, cb, data, s, length, b, e); }
	MaybeLocal<Function> GetFunction(Local<Context>) { return MaybeLocal<Function>::Of(kw::template_function(Id(this))); }
	Local<ObjectTemplate> PrototypeTemplate() { return Local<ObjectTemplate>::Of(kw::template_part(Id(this), 0)); }
	Local<ObjectTemplate> InstanceTemplate() { return Local<ObjectTemplate>::Of(kw::template_part(Id(this), 1)); }
	void Inherit(Local<FunctionTemplate> p) { kw::template_inherit(Id(this), p.id()); }
	void SetClassName(Local<String> n) { kw::template_name(Id(this), n.id()); }
	bool HasInstance(Local<Value> v) { return kw::template_has_instance(Id(this), v.id()); }
	void RemovePrototype() {} void ReadOnlyPrototype() {} void SetLength(int) {}
};
inline Local<Signature> Signature::New(Isolate*, Local<FunctionTemplate> t) { return Local<Signature>::Of(t.id()); }
inline void Template::SetAccessorProperty(Local<Name> k, Local<FunctionTemplate> g, Local<FunctionTemplate> s, PropertyAttribute a) { kw::template_accessor(Id(this), k.id(), g.id(), s.id(), a); }
/** Objects of the same names: those given by std::span<std::string_view>. */
class DictionaryTemplate : public Data {
 public:
	static Local<DictionaryTemplate> New(Isolate*, MemorySpan<const std::string_view> names) { std::vector<H> v; for (auto& n : names) v.push_back(kw::utf8(n.data(), n.size())); return Local<DictionaryTemplate>::Of(kw::array_of(v.data(), v.size())); }
	Local<Object> NewInstance(Local<Context>, MemorySpan<MaybeLocal<Value>> values) {
		std::vector<H> k, v;
		for (size_t i = 0; i < values.size(); i++) if (!values[i].IsEmpty()) { k.push_back(kw::get_index(Id(this), i)); v.push_back(values[i].FromMaybe(Local<Value>()).id()); }
		return Local<Object>::Of(kw::object_of(kw::make(kw::mNullProto), k.data(), v.data(), k.size()));
	}
};

class Exception {
 public:
	static Local<Value> Error(Local<String> m, Local<Value> = Local<Value>()) { return Local<Value>::Of(kw::make_error(kw::eError, m.id())); }
	static Local<Value> TypeError(Local<String> m, Local<Value> = Local<Value>()) { return Local<Value>::Of(kw::make_error(kw::eTypeError, m.id())); }
	static Local<Value> RangeError(Local<String> m, Local<Value> = Local<Value>()) { return Local<Value>::Of(kw::make_error(kw::eRangeError, m.id())); }
	static Local<Value> ReferenceError(Local<String> m, Local<Value> = Local<Value>()) { return Local<Value>::Of(kw::make_error(kw::eReferenceError, m.id())); }
	static Local<Value> SyntaxError(Local<String> m, Local<Value> = Local<Value>()) { return Local<Value>::Of(kw::make_error(kw::eSyntaxError, m.id())); }
	static Local<Message> CreateMessage(Isolate*, Local<Value>);
};
class StackFrame : public Data { public: int GetLineNumber() const { return 0; } int GetColumn() const { return 0; } Local<String> GetScriptName() const { return {}; } Local<String> GetFunctionName() const { return {}; } bool IsEval() const { return false; } int GetScriptId() const { return 0; } bool IsUserJavaScript() const { return true; } };
class StackTrace : public Data { public: enum StackTraceOptions { kDetailed }; int GetFrameCount() const { return 0; } Local<StackFrame> GetFrame(Isolate*, uint32_t) const { return {}; } static Local<StackTrace> CurrentStackTrace(Isolate*, int, StackTraceOptions = kDetailed) { return {}; } };
class Message : public Data {};
class TryCatch {
 public:
	explicit TryCatch(Isolate*) { kw::try_begin(); }
	~TryCatch() { kw::try_end(rethrown_); }
	TryCatch(const TryCatch&) = delete;
	bool HasCaught() const { return kw::caught() != 0; }
	bool CanContinue() const { return true; }
	bool HasTerminated() const { return false; }
	Local<Value> Exception() const { return Local<Value>::Of(kw::caught()); }
	Local<v8::Message> Message() const { return {}; }
	MaybeLocal<Value> StackTrace(Local<Context>) const { return {}; }
	Local<Value> ReThrow() { rethrown_ = true; return {}; }
	void Reset() { kw::clear_caught(); }
	void SetVerbose(bool) {} void SetCaptureMessage(bool) {} bool IsVerbose() const { return false; }
 private:
	bool rethrown_ = false;
};
class MicrotaskQueue { public: void EnqueueMicrotask(Isolate*, void (*)(void*), void*) {} void PerformCheckpoint(Isolate*) { kw::microtasks(); } bool IsRunningMicrotasks() const { return false; } int GetMicrotasksScopeDepth() const { return 0; } };
class MicrotasksScope { public: enum Type { kRunMicrotasks, kDoNotRunMicrotasks }; MicrotasksScope(Isolate*, Type) {} MicrotasksScope(Local<Context>, Type) {} static void PerformCheckpoint(Isolate*) { kw::microtasks(); } };
class Context : public Data {
 public:
	Local<Object> Global() { return Local<Object>::Of(kw::make(kw::mGlobal)); }
	Isolate* GetIsolate();
	MicrotaskQueue* GetMicrotaskQueue() { static MicrotaskQueue q; return &q; }
	void Enter() {} void Exit() {}
	class Scope { public: explicit Scope(Local<Context>) {} ~Scope() {} };
};
class StartupData { public: const char* data; int raw_size; };
class Isolate {
 public:
	enum GarbageCollectionType { kFullGarbageCollection, kMinorGarbageCollection };
	struct CreateParams {};
	class Scope { public: explicit Scope(Isolate*) {} ~Scope() {} };
	class DisallowJavascriptExecutionScope { public: enum OnFailure { CRASH_ON_FAILURE, THROW_ON_FAILURE, DUMP_ON_FAILURE }; DisallowJavascriptExecutionScope(Isolate*, OnFailure) {} ~DisallowJavascriptExecutionScope() {} };
	class AllowJavascriptExecutionScope { public: AllowJavascriptExecutionScope(Isolate*) {} ~AllowJavascriptExecutionScope() {} };
	static Isolate* GetCurrent() { static Isolate* i = new Isolate(); return i; }
	static Isolate* TryGetCurrent() { return GetCurrent(); }
	Local<Context> GetCurrentContext() { return Local<Context>::Of(kw::make(kw::mGlobal)); }
	Local<Context> GetEnteredOrMicrotaskContext() { return GetCurrentContext(); }
	bool InContext() { return true; }
	Local<Value> ThrowException(Local<Value> e) { kw::throw_value(e.id()); return Local<Value>::Of(kw::make(kw::mUndefined)); }
	Local<Value> ThrowError(Local<String> m) { return ThrowException(Exception::Error(m)); }
	bool HasPendingException() { return kw::caught() != 0; }
	bool IsExecutionTerminating() { return false; } void TerminateExecution() {} void CancelTerminateExecution() {}
	int64_t AdjustAmountOfExternalAllocatedMemory(int64_t) { return 0; }
	void LowMemoryNotification() {} void RequestInterrupt(void (*)(Isolate*, void*), void*) {}
	void SetData(uint32_t, void*) {} void* GetData(uint32_t) { return nullptr; }
	Local<Value> GetContinuationPreservedEmbedderData() { return Local<Value>::Of(kw::make(kw::mUndefined)); }
	void SetContinuationPreservedEmbedderData(Local<Value>) {}
	Local<Data> GetContinuationPreservedEmbedderDataV2() { return Local<Data>::Of(kw::make(kw::mUndefined)); }
	void SetContinuationPreservedEmbedderDataV2(Local<Data>) {}
	static uint32_t GetNumberOfDataSlots() { return 4; }
	void PerformMicrotaskCheckpoint() { kw::microtasks(); }
};
class ExternalMemoryAccounter { public: void Increase(Isolate*, size_t) {} void Decrease(Isolate*, size_t) {} void Update(Isolate*, int64_t) {} };
template <class T> class LocalVector {
 public:
	explicit LocalVector(Isolate*) {} LocalVector(Isolate*, size_t n) : v_(n) {} LocalVector(Isolate*, std::initializer_list<Local<T>> l) : v_(l) {}
	Local<T>* data() { return v_.data(); } const Local<T>* data() const { return v_.data(); } size_t size() const { return v_.size(); } bool empty() const { return v_.empty(); }
	Local<T>& operator[](size_t i) { return v_[i]; } auto begin() { return v_.begin(); } auto end() { return v_.end(); } auto begin() const { return v_.begin(); } auto end() const { return v_.end(); }
	void push_back(Local<T> x) { v_.push_back(x); } template <class... A> void emplace_back(A&&... a) { v_.emplace_back(std::forward<A>(a)...); } void reserve(size_t n) { v_.reserve(n); } void resize(size_t n) { v_.resize(n); } void clear() { v_.clear(); } Local<T>& back() { return v_.back(); } void pop_back() { v_.pop_back(); }
 private: std::vector<Local<T>> v_;
};
class JSON { public: static MaybeLocal<String> Stringify(Local<Context>, Local<Value> v, Local<String> = Local<String>()) { return MaybeLocal<String>::Of(kw::json(v.id())); } static MaybeLocal<Value> Parse(Local<Context>, Local<String>) { return {}; } };
class EmbedderGraph { public: class Node { public: enum class Detachedness { kUnknown, kAttached, kDetached }; virtual ~Node() = default; virtual const char* Name() = 0; virtual size_t SizeInBytes() = 0; virtual Node* WrapperNode() { return nullptr; } virtual bool IsRootNode() { return false; } virtual const char* NamePrefix() { return nullptr; } virtual Detachedness GetDetachedness() { return Detachedness::kUnknown; } }; };
class HeapSnapshot; class SnapshotCreator; class Module; class Script; class UnboundScript; class OutputStream { public: enum WriteResult { kContinue, kAbort }; virtual ~OutputStream() = default; virtual void EndOfStream() = 0; virtual int GetChunkSize() { return 1024; } virtual WriteResult WriteAsciiChunk(char*, int) = 0; }; class CppHeap; class Platform; class TracingController { public: class TraceStateObserver {}; }; class CpuProfile; class CpuProfiler;
class ValueSerializer { public: Maybe<bool> WriteValue(Local<Context>, Local<Value> v) { return kw::serializer_write(Id(this), v.id()) ? Just(true) : Nothing<bool>(); } };
class ValueDeserializer { public: MaybeLocal<Value> ReadValue(Local<Context>) { return MaybeLocal<Value>::Of(kw::serializer_read(Id(this))); } };
class HeapProfiler { public: struct HeapSnapshotOptions {}; };
class V8 { public: static const char* GetVersion() { return "13.6"; } };
struct OOMDetails {}; struct ModifyCodeGenerationFromStringsResult {};
enum ArrayBufferCreationMode { kInternalized, kExternalized };
inline Isolate* Object::GetIsolate() { return Isolate::GetCurrent(); }
inline Isolate* Context::GetIsolate() { return Isolate::GetCurrent(); }
inline Local<Context> Object::GetCreationContextChecked() { return Isolate::GetCurrent()->GetCurrentContext(); }
inline MaybeLocal<Context> Object::GetCreationContext() { return GetCreationContextChecked(); }
template <class T> Isolate* FunctionCallbackInfo<T>::GetIsolate() const { return Isolate::GetCurrent(); }
template <class T> Isolate* ReturnValue<T>::GetIsolate() const { return Isolate::GetCurrent(); }
template <class T> Isolate* WeakCallbackInfo<T>::GetIsolate() const { return Isolate::GetCurrent(); }
template <class T> class PropertyCallbackInfo { public: Isolate* GetIsolate() const { return Isolate::GetCurrent(); } };
}  // namespace v8
namespace v8_inspector { class StringView { public: bool is8Bit() const { return true; } const uint8_t* characters8() const { return nullptr; } const uint16_t* characters16() const { return nullptr; } size_t length() const { return 0; } }; }
namespace cppgc { class AllocationHandle; class Visitor; }
#endif  // UNKERNEL_V8_H_
