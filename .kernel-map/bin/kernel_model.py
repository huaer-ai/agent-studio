#!/usr/bin/env python3
"""kernel-map 内核元模型（metamodel 2）：内核是一份填进固定概念模型的数据。

The kernel of a system is not prose. It is an instance of a fixed metamodel:
sixteen element kinds (the alphabet), each with fixed fields and typed references
(the grammar), each paired with a code artifact (the pairing), plus closure rules
that make the elements interlock (every action has an example, every rule an
enforcement, every external call a failure semantics, core scenarios pulling the
backbone actions, ...). A project's kernel is `kernel.yaml` (or `kernel.toml`),
which fills this model; `KERNEL.md` is rendered from it.
kernel_studio.py is a local web workbench that shows the model as diagrams and edits it.

Usage:
  python3 kernel_model.py validate [--root DIR] [--spec FILE] [--json] [--system ID]
  python3 kernel_model.py render   [--root DIR] [--spec FILE] [--write] [--compact | --full] [--system ID]
  python3 kernel_model.py format   [--root DIR] [--spec FILE] [--write]
  python3 kernel_model.py convert  [--root DIR]
  python3 kernel_model.py schema   [--json]
  python3 kernel_model.py draft    --inventory .kernel-map/out/inventory.json [--out kernel.draft.yaml]

  validate  check the kernel against the metamodel: 错误 (malformed: fix first),
            缺口 (incomplete: a human must close it), 提示. Exit 0 when there is no 错误.
  render    print KERNEL.md (the human and AI view); --write writes it next to the kernel file, in the form
            check.view says (full or compact). --compact / --full only change what is printed.
  format    print the kernel file in canonical layout (--write rewrites it in place).
  A root whose kernel.yaml has a top-level `systems` is a system map (several systems in one repo): validate prints
            the map's findings, then each system's; render prints the map (--write: the map's and every system's
            KERNEL.md); --system ID limits both to one system. See references/metamodel.md.
  convert   turn kernel.toml into kernel.yaml (and remove kernel.toml).
  schema    print the metamodel itself (markdown), or a JSON Schema for editors (--json).
  draft     turn an inventory into a kernel.yaml skeleton holding only facts read from code.

Standard library only. kernel.yaml is read by kernel_yaml.py (next to this file);
kernel.toml needs Python 3.11+ (tomllib). check_alignment.py, guard_kernel.py and
kernel_studio.py import this module, so keep them together.
"""
import argparse
import copy
import datetime
import fnmatch
import hashlib
import json
import math
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kernel_yaml  # noqa: E402

try:
    import tomllib
except ImportError:  # Python < 3.11
    try:
        import tomli as tomllib  # type: ignore
    except ImportError:
        tomllib = None

METAMODEL = 2
SPEC_FILE = "kernel.yaml"                              # what new kernels are written as
SPEC_FILES = ("kernel.yaml", "kernel.yml", "kernel.toml")   # what is read, in this order
VIEW_FILE = "KERNEL.md"
LEGACY_BLOCK = re.compile(r"```toml[ \t]+kernel-spec[ \t]*\n(.*?)\n```", re.S)
VIEW_LIMIT = 24 * 1024     # bytes: some tools (Antigravity @-mentions) read only this much of one file
RENDER_CMD = "python3 .kernel-map/bin/kernel_model.py render --write"

# ================================================================ the metamodel (data)
#
# Field types:
#   str      a string                         strs     a list of strings (one string is accepted)
#   bool     true / false                     enum     one of `choices`
#   ref      the id of one element of kinds `to`          refs   a list of such ids
#   prop     "Object.prop"                     state    "Machine.state"
#   stateset a list of "Machine.state" (one machine)
#   on       a list of object ids or "Object.prop"        any    a list of ids of any kind
#   props    a list of "Object.prop"           key      a property name, or a list of them (a composite key)
#   anchor   "path" or "path::Symbol": where the code half of the pair lives    anchors  a list
#   paths    a list of path globs ("src/domain/" = that directory)
#   typed    a table name -> type expression or {type, def, unique, immutable, pii}
#   states   a table state -> definition      options  a table label -> consequence
#   transitions  a list of {from, to, by}     lifecycle  {retain, delete, migrate, stock}
#   triggers a list of {enters | done | every, after, mode}: when the system runs an action by itself
#   scalar   one plain value: text, number or true / false
#   exposes  a list of action or object ids
#   xref     "system.contract": a contract of another system in the same repo (resolved by the system map, not here)


def F(t, req=False, to=None, choices=None, desc=""):
    return {"type": t, "req": req, "to": to, "choices": choices, "desc": desc}


SOURCES = ("human", "code", "inferred", "default")
SOURCE_LABEL = {"human": "人", "code": "代码", "inferred": "推测", "default": "默认"}

ENVELOPE = {
    "term": F("str", desc="业务上怎么叫它：人说的那个词，会进术语表"),
    "def": F("str", desc="一句话定义"),
    "not": F("strs", desc="它不是什么（反例、易混淆的词）"),
    "avoid": F("strs", desc="代码里不许用来指它的名字（同义词、旧名）；检查器会拦"),
    "why": F("str", desc="理由：为什么是这样"),
    "source": F("enum", choices=SOURCES,
                desc="来源：human 人确认 · code 从代码读出 · inferred 推测 · default 按常见做法填写。省略即 inferred"),
    "at": F("strs", desc="证据位置 path:line"),
    "pending": F("refs", to=("decision",), desc="这个元素取决于哪些还没做的决定"),
}

BASE_TYPES = ("string", "text", "int", "decimal", "float", "bool", "date", "datetime", "duration",
              "uuid", "bytes", "json")

KINDS = {
    # ---------------------------------------------------------------- 场景：为什么存在、核心用户旅程
    "scenario": {
        "label": "核心场景", "group": "场景", "dims": [], "id": r"S\d+",
        "pair": "贯穿各步动作的验收测试（或各步对应的 example）",
        "doc": "系统为什么存在：3–5 条核心用户旅程，把主角、主干动作和最终结果串成故事，用来牵引模型、区分主干与枝节。",
        "def": "一句话故事：谁在什么情形下完成什么目标",
        "fields": {
            "title": F("str", True, desc="场景短标题，如 下单并完成支付、路由到目标主机执行"),
            "actor": F("ref", to=("role",), desc="发起这条旅程的主角（可选；省略时由首步动作的执行者看出）"),
            "steps": F("refs", to=("action",), desc="依次经过的核心动作；空表示尚未落地（缺口 C30）"),
            "outcome": F("str", True, desc="成功时世界变成什么样（用户得到什么结果）"),
            "examples": F("refs", to=("example",), desc="验证这条主干旅程的验收例子（可选）"),
        },
        "required": ["title", "def", "outcome"],
    },
    # ---------------------------------------------------------------- 名词：系统是什么
    "glossary": {
        "label": "术语", "group": "名词", "dims": ["K1"], "id": r"[^\s.]+",
        "pair": "代码里的类型名不使用 avoid 里的名字",
        "doc": "术语表里单独的一条，编号就是这个词。只为“不是任何元素、但必须说清”的词而设；"
               "对象、动作等元素自己的 term 字段已经进了术语表，不必重复。",
        "def": "这个词的意思",
        "fields": {"means": F("ref", to="*", desc="这个词指的是哪个元素（可选）")},
        "required": ["def"],
    },
    "value": {
        "label": "值类型", "group": "名词", "dims": ["K2"], "id": r"[A-Za-z_][\w]*",
        "pair": "类型别名、branded type 或值对象（anchor）",
        "doc": "带语义的值：金额以分为单位、时间一律 UTC、ID 的格式。属性的类型可以引用它。"
               "一组固定取值、可以任选的（如币种），写成 base = enum；会按规则从一个值变到另一个值的，写成状态机。"
               "写了 const 的是具名常量，也就是业务参数（支付时限、重试次数、税率）：它不能当属性的类型，"
               "由规则（uses）和自动触发（after）引用。",
        "def": "这个值是什么、怎么解释",
        "fields": {
            "base": F("enum", True, choices=BASE_TYPES + ("enum",), desc="基础类型；enum 表示从 values 里取值"),
            "values": F("strs", desc="base = enum 时的取值"),
            "unit": F("str", desc="单位，如 分、ms"),
            "format": F("str", desc="格式或正则"),
            "range": F("str", desc="取值范围，如 0..、1..100"),
            "tz": F("str", desc="时区约定"),
            "const": F("scalar", desc="写了它，这个值就是一个具名常量（业务参数），这里是它的取值，如 30m、3、0.06；"
                                     "range 写允许调到的范围"),
            "anchor": F("anchor", desc="代码里的定义；常量指向代码里唯一定义它的地方"),
        },
        "required": ["def", "base"],
    },
    "object": {
        "label": "对象", "group": "名词", "dims": ["K2", "K6", "K11"], "id": r"[A-Za-z_][\w]*",
        "pair": "唯一的类型定义（anchor），必须在所属模块里",
        "doc": "系统里的东西（实体），有自己的标识。属性的类型只能是基础类型、值类型、对象或状态机；"
               "类型是对象的属性表示组合：被包含的对象随它一起存在。",
        "def": "一句话说明它是什么",
        "fields": {
            "module": F("ref", True, to=("module",), desc="定义它的模块"),
            "key": F("key", True, desc="标识它的属性；几个属性合起来才唯一时写成列表，如 [order, sku]"),
            "props": F("typed", True, desc="属性：名字 = 类型表达式（T、T?、[T]），或 {type, def, unique, immutable, pii, derived}；"
                                         "immutable 表示创建后不能再改，derived 写它怎么由别的属性算出来（派生属性不能被动作直接写）"),
            "persisted": F("bool", True, desc="是否持久化；true 时 K11 要求写生命周期"),
            "owner": F("str", desc="K6：表示归属者的属性"),
            "tenant": F("str", desc="K6：表示租户的属性"),
            "readers": F("refs", to=("role",), desc="K6：谁看得见"),
            "lifecycle": F("lifecycle", desc="K11：{retain 保留多久, delete 删除方式, migrate 迁移策略, stock 存量体检结论}"),
            "anchor": F("anchor", desc="代码里的唯一定义"),
        },
        "required": ["term", "def", "module", "key", "props", "persisted"],
    },
    "link": {
        "label": "关系", "group": "名词", "dims": ["K2"], "id": r"[A-Za-z_][\w]*",
        "pair": "外键、引用字段或组合（via）",
        "doc": "两个各有标识的对象之间的引用（外键、引用字段）。对象属性里直接嵌套的对象（如 [OrderLine]）是组合，"
               "已经隐含一条关系，不必再写；要给组合补基数或删除策略时才写，via 指向那个属性。",
        "def": "这条关系的含义",
        "fields": {
            "from": F("ref", True, to=("object",), desc="关系的一端"), "to": F("ref", True, to=("object",), desc="关系的另一端"),
            "card": F("enum", True, choices=("1:1", "1:n", "n:1", "n:m"),
                      desc="基数，按 from:to 读：1:n 表示一个 from 对应多个 to"),
            "via": F("str", desc="承载关系的属性：from 或 to 上的一个属性，类型是另一端的对象，或另一端键的类型（外键）"),
            "on_delete": F("enum", choices=("cascade", "restrict", "nullify", "none"), desc="删除 from 时 to 怎样"),
        },
        "required": ["from", "to", "card"],
    },
    "module": {
        "label": "模块", "group": "名词", "dims": ["K3"], "id": r"[A-Za-z_][\w-]*",
        "pair": "目录，以及依赖白名单（检查器按 import 检查）",
        "doc": "边界。kind = kernel 的模块整块属于内核（只能由人改）；branch 是可整块重生成的树枝；shared 是共享件。",
        "def": "这个模块负责什么",
        "fields": {
            "kind": F("enum", True, choices=("kernel", "branch", "shared"), desc="层：内核 / 树枝 / 共享件"),
            "paths": F("paths", True, desc="目录"),
            "depends_on": F("refs", True, to=("module", "*"), desc="可以依赖的模块；[] 表示不依赖任何模块，\"*\" 表示不限"),
        },
        "required": ["def", "kind", "paths", "depends_on"],
    },
    # ---------------------------------------------------------------- 动词：系统怎么变
    "machine": {
        "label": "状态机", "group": "动词", "dims": ["K4"], "id": r"[A-Za-z_][\w]*",
        "pair": "枚举定义（anchor）+ 写入区（writes_in）：状态只能在那里被赋值",
        "doc": "某个对象的某个属性能处于哪些状态、怎么变。每条迁移都由一个动作触发。"
               "值会按规则变化（有先后、有限制）的属性写成状态机；只是从一组值里任选的，写成枚举值类型。",
        "def": "这套状态描述什么",
        "fields": {
            "object": F("ref", True, to=("object",), desc="状态属于哪个对象"),
            "field": F("str", True, desc="对象上承载状态的属性；它的类型必须就是这个状态机"),
            "states": F("states", True, desc="状态 = 定义"),
            "initial": F("strs", True, desc="初始状态：创建对象的动作让它处于这里"),
            "terminal": F("strs", desc="终止状态"),
            "transitions": F("transitions", True, desc="[{from, to, by}]：by 是触发迁移的动作"),
            "writes_in": F("paths", desc="只有这里可以给状态字段赋值；省略即对象所属模块"),
            "literals": F("enum", choices=("forbid", "warn", "allow"), desc="写入区之外裸用状态值：禁止 / 提示 / 允许（默认 warn）"),
            "scope": F("paths", desc="这套状态适用的目录（默认全部）"),
            "anchor": F("anchor", desc="枚举的定义"),
        },
        "required": ["object", "field", "states", "initial", "transitions"],
    },
    "action": {
        "label": "动作", "group": "动词", "dims": ["K4", "K6", "K7", "K10"], "id": r"[A-Za-z_][\w]*",
        "pair": "唯一的入口函数（anchor），必须在所属模块里",
        "doc": "系统里的核心操作：既可以是改变对象的写动作（默认 mutate：创建 creates、删除 deletes、状态迁移、改属性 writes），"
               "也可以是只读查询/决策（read）、路由/转发/代理（route）、或编排多个下级动作的主干动作（orchestrate，下级动作写 invokes）。"
               "写清谁能做（actors）、前提（requires）、一致性、调用的外部依赖。",
        "def": "一句话说明它做什么",
        "fields": {
            "kind": F("enum", choices=("mutate", "read", "route", "orchestrate"),
                      desc="类型：mutate 改数据或状态（默认）· read 只读查询或决策 · route 路由、转发或代理 · orchestrate 编排或协调多个动作"),
            "module": F("ref", True, to=("module",), desc="入口函数所在的模块"),
            "on": F("refs", True, to=("object",), desc="作用于哪些对象（创建、删除、改动、读取或路由的对象都要在这里）"),
            "params": F("typed", desc="参数：名字 = 类型表达式"),
            "creates": F("refs", to=("object",), desc="创建哪些对象；新对象处于状态机的初始状态"),
            "deletes": F("refs", to=("object",), desc="删除哪些对象"),
            "writes": F("props", desc="改了哪些已有对象的普通属性。状态字段的改变写在状态机的迁移里，"
                                     "创建时写入的属性不用列"),
            "invokes": F("refs", to=("action",), desc="编排或路由时同步调用的其他动作（如路由到目标主机执行、串联子步骤）"),
            "requires": F("refs", to=("rule",), desc="前置规则（kind = guard 或 authz）"),
            "actors": F("refs", to=("role",), desc="K6：谁能触发（自动触发的动作写系统角色）"),
            "triggers": F("triggers", desc="自动触发：系统在什么时候自己执行它。每条写且只写 enters（进入某状态）、"
                                           "done（另一个动作成功后）、every（定时）之一；可加 after（再等多久：时长或时长常量）"
                                           "和 mode（same 与触发它的动作同一事务；later 事后执行、最终一致，默认）"),
            "calls": F("refs", to=("dependency",), desc="K10：用到的外部依赖"),
            "emits": F("refs", to=("contract",), desc="K9：发出的事件或消息（kind = event 的契约）"),
            "atomic": F("bool", desc="K7：全部效果要么一起成功，要么都不发生"),
            "idempotent_by": F("str", desc="K7：幂等键（一个参数名），或 natural（天然幂等）、none（不幂等）"),
            "concurrency": F("enum", choices=("serial", "optimistic", "pessimistic", "none"), desc="K7：并发控制"),
            "anchor": F("anchor", desc="唯一的入口函数"),
        },
        "required": ["term", "def", "module", "on"],
    },
    "rule": {
        "label": "规则", "group": "动词", "dims": ["K5", "K6"], "id": r"I\d+",
        "pair": "强制它的东西（enforced_by）：类型、数据库约束、断言、测试",
        "doc": "invariant 永远为真；guard 是动作的前提；authz 是授权条件。每条都要写由什么强制。“处于某状态时某属性必须有值/为空”用 when + present/absent 写成结构，不写在 def 里。",
        "def": "规则本身：一句能判断真假的话",
        "fields": {
            "kind": F("enum", True, choices=("invariant", "guard", "authz"),
                      desc="invariant 不变量：任何时候都成立 · guard 前提：动作执行前必须成立 · authz 授权：谁可以做"),
            "on": F("on", desc="约束什么：对象，或对象的某个属性（Object.prop）。状态条件规则可以不写，由 present、absent 推出"),
            "when": F("stateset", desc="状态条件（只用于 invariant）：对象处于这些状态（Machine.state）时，"
                                       "present 里的属性必须有值，absent 里的必须为空"),
            "present": F("props", desc="状态条件：处于 when 的状态时必须有值的属性"),
            "absent": F("props", desc="状态条件：处于 when 的状态时必须为空的属性（类型要允许为空：T?）"),
            "roles": F("refs", to=("role",), desc="authz：条件里提到的角色"),
            "uses": F("refs", to=("value",), desc="规则里用到的常量（写了 const 的值类型），如最多几行、免运费门槛"),
            "enforced_by": F("anchors", desc="由什么强制：类型、数据库约束、断言函数、测试；空表示没有强制（内核缺口）。"
                                             "断言函数要被每个可能破坏它的动作调用，检查器会核对"),
        },
        "required": ["def", "kind"],
    },
    "role": {
        "label": "角色", "group": "动词", "dims": ["K6"], "id": r"[A-Za-z_][\w]*",
        "pair": "授权策略或身份类型（anchor）",
        "doc": "谁：人、系统内部的执行者、外部系统。",
        "def": "这是谁",
        "fields": {
            "kind": F("enum", True, choices=("human", "system", "external"),
                      desc="human 人 · system 系统内部的执行者（定时任务、后台进程）· external 外部系统"),
            "anchor": F("anchor", desc="代码里的身份类型或授权策略"),
        },
        "required": ["def", "kind"],
    },
    "failure": {
        "label": "失败", "group": "动词", "dims": ["K8"], "id": r"F\d+",
        "pair": "显式的错误类型（error）",
        "doc": "某个动作在某种原因下失败时，系统怎么做、对象停在哪个状态、用户看到什么。",
        "def": "可选：这种失败的概述",
        "fields": {
            "during": F("refs", True, to=("action",), desc="在哪些动作里发生"),
            "cause": F("enum", True, choices=("timeout", "unavailable", "rejected", "conflict", "duplicate",
                                              "invalid", "partial", "crash"), desc="原因"),
            "dependency": F("ref", to=("dependency",), desc="出错的外部依赖"),
            "rule": F("ref", to=("rule",), desc="cause = rejected 时，被违反的规则"),
            "response": F("enum", True, choices=("retry", "compensate", "fail", "degrade", "queue"),
                          desc="系统怎么做：重试 · 补偿 · 直接失败 · 降级 · 排队稍后处理"),
            "retry": F("str", desc="重试策略"),
            "leaves": F("state", desc="对象停在哪个状态（Machine.state）"),
            "user_sees": F("str", True, desc="用户看到什么（文案或错误码）"),
            "error": F("anchor", desc="显式的错误类型"),
        },
        "required": ["during", "cause", "response", "user_sees"],
    },
    # ---------------------------------------------------------------- 承诺：对外承诺了什么（不可逆）
    "contract": {
        "label": "契约", "group": "承诺", "dims": ["K9"], "id": r"[A-Za-z_][\w.-]*",
        "pair": "唯一来源文件（spec）+ 契约测试（tested_by）",
        "doc": "别人依赖的形状：API、事件、文件格式、持久化 schema。",
        "def": "对外承诺的是什么",
        "fields": {
            "kind": F("enum", True, choices=("http", "event", "rpc", "file", "db", "cli", "lib"), desc="形式"),
            "direction": F("enum", choices=("out", "in"),
                           desc="方向：out 我们提供或发出（默认）；in 别人发来、我们接收，如订阅的外部事件、回调"),
            "exposes": F("exposes", True, desc="暴露的动作（操作）或对象（数据形状）；入站事件写消息的对象和收到后执行的动作"),
            "spec": F("anchor", desc="唯一来源，如 openapi.yaml、schema.proto、db/migrations/"),
            "compat": F("enum", True, choices=("frozen", "additive", "versioned", "internal"),
                        desc="兼容策略：冻结 / 只增不改 / 版本化 / 仅内部"),
            "consumers": F("strs", desc="谁在依赖"),
            "tested_by": F("anchors", desc="契约测试"),
            "from": F("xref", desc="入站事件（kind = event、direction = in）来自仓库里另一个系统：写“系统.契约”，是对方的出站事件契约；"
                                   "在系统地图里核对。单个内核只检查格式"),
            "locked": F("bool", desc="spec 是否只能由人改：true 锁住；false 永不锁；不写时，spec 在树枝或共享件模块的路径里就不锁，其余锁住"),
        },
        "required": ["def", "kind", "exposes", "compat"],
    },
    "dependency": {
        "label": "外部依赖", "group": "承诺", "dims": ["K10"], "id": r"[A-Za-z_][\w.-]*",
        "pair": "端口目录（port）：它的包只许在那里被 import",
        "doc": "系统接在哪些外部服务、模型、平台上；对它们做了什么假设；能不能换。",
        "def": "用它来做什么",
        "fields": {
            "kind": F("enum", True, choices=("service", "model", "platform", "store", "library"), desc="类别"),
            "port": F("paths", desc="适配器所在目录（在某个模块里）：只有这里可以直接使用它"),
            "packages": F("strs", desc="它的包名或 import 名，如 stripe、@aws-sdk/client-s3"),
            "assumes": F("strs", desc="我们对它的假设"),
            "replaceable": F("enum", True, choices=("easy", "hard", "no"), desc="换掉它的难度"),
            "env": F("strs", desc="相关的环境变量名（只写名字）"),
            "provided_by": F("xref", desc="这个依赖是仓库里的另一个系统：写“系统.契约”，经过对方的接口契约（http、rpc……）调用，kind 写 service；"
                                         "在系统地图里核对。单个内核只检查格式"),
        },
        "required": ["def", "kind", "replaceable"],
    },
    "quality": {
        "label": "质量约束", "group": "承诺", "dims": ["K12"], "id": r"N\d+",
        "pair": "测量它的测试或监控（measured_by）",
        "doc": "规模、延迟、成本、安全、隐私的硬线。",
        "def": "可选：这条线的概述",
        "fields": {
            "target": F("refs", to=("action", "contract", "object", "module", "dependency"), desc="约束谁；省略表示整个系统"),
            "metric": F("str", True, desc="指标，如 P95 延迟、单次成本"),
            "threshold": F("str", True, desc="阈值，如 < 300 ms"),
            "measured_by": F("anchors", desc="怎么测；空表示没有测量（内核缺口）"),
        },
        "required": ["metric", "threshold"],
    },
    # ---------------------------------------------------------------- 证据：怎么知道它是对的
    "example": {
        "label": "验收例子", "group": "证据", "dims": ["K13"], "id": r"E\d+",
        "pair": "以编号标记的验收测试（在 [kernel] acceptance 目录里）",
        "doc": "给定……当（某个动作）……则……。一个例子只演练一个动作。",
        "def": "可选：这个例子演示什么",
        "fields": {
            "given": F("str", True, desc="给定：开始时的情形"),
            "when": F("ref", True, to=("action",), desc="当：执行哪个动作"),
            "then": F("str", True, desc="则：应该发生什么"),
            "outcome": F("enum", choices=("ok", "rejected", "failed"), desc="成功 · 被规则拒绝 · 失败；默认 ok"),
            "starts_in": F("state", desc="开始时对象处于哪个状态；对象由这个动作创建时不写"),
            "ends_in": F("state", desc="结束时对象处于哪个状态"),
            "verifies": F("refs", to=("rule",), desc="验证哪些规则"),
            "fails": F("ref", to=("failure",), desc="outcome = failed 时演示的失败"),
        },
        "required": ["given", "when", "then"],
    },
    # ---------------------------------------------------------------- 治理：谁决定、还缺什么
    "decision": {
        "label": "决定", "group": "治理", "dims": [], "id": r"Q\d+",
        "pair": "—",
        "doc": "没有 chosen 就是待决问题；有了就是一条记录在案的决定。deviates 写“平均项目会怎么做”。"
               "待决时，受影响的元素在自己的 pending 里写上它；做出决定后，把它们记进 affects 留档。",
        "def": "可选：问题的背景",
        "fields": {
            "question": F("str", True, desc="要决定的问题"),
            "options": F("options", True, desc="选项 = 后果"),
            "chosen": F("str", desc="选中的选项；省略表示待决"),
            "affects": F("any", desc="受影响的元素（留档）。待决时以各元素的 pending 为准，这里不用写"),
            "deviates": F("str", desc="与平均项目不同：常见做法是什么"),
            "date": F("str", desc="决定的日期"),
        },
        "required": ["question", "options"],
    },
}

HEADER = {
    "name": F("str", True), "purpose": F("str", True, desc="三句话以内：为谁、解决什么、最核心的流程"),
    "non_goals": F("strs", desc="刻意不做什么（反例边界）：写清系统拒绝成为什么，挡住偏离初心的功能蔓延"),
    "status": F("enum", True, choices=("draft", "confirmed")), "date": F("str"),
    "guard": F("paths", desc="模块之外、也只能由人改的路径，如 db/migrations/"),
    "acceptance": F("str", desc="验收测试目录，默认 tests/acceptance/"),
}

DIMENSIONS = [
    ("K1", "术语", "名词"), ("K2", "实体与数据", "名词"), ("K3", "边界", "名词"),
    ("K4", "状态与迁移", "动词"), ("K5", "不变量", "动词"), ("K6", "权限与归属", "动词"),
    ("K7", "一致性与并发", "动词"), ("K8", "失败语义", "动词"),
    ("K9", "对外契约", "承诺"), ("K10", "外部依赖", "承诺"), ("K11", "数据生命周期", "承诺"),
    ("K12", "质量约束", "承诺"), ("K13", "验收例子", "证据"),
]
DIM_NAME = {k: n for k, n, _ in DIMENSIONS}
NA_ALLOWED = {"K4", "K5", "K6", "K7", "K8", "K9", "K10", "K11", "K12"}
DIM_CARRIERS = {
    "K1": "所有元素的 term/def/not/avoid，加 glossary", "K2": "value · object · link", "K3": "module",
    "K4": "machine（迁移由 action 触发；系统自己触发的写在 action.triggers）", "K5": "rule（kind = invariant 或 guard）",
    "K6": "role · action.actors · rule（kind = authz）· object.owner/tenant/readers",
    "K7": "action.atomic/idempotent_by/concurrency，自动触发的 mode", "K8": "failure", "K9": "contract",
    "K10": "dependency · action.calls", "K11": "object.persisted/lifecycle", "K12": "quality · 属性的 pii 标记",
    "K13": "example",
}

for _k, _spec in KINDS.items():   # a kind's own fields must not shadow the envelope
    assert not set(_spec["fields"]) & set(ENVELOPE), (_k, set(_spec["fields"]) & set(ENVELOPE))


def fields_of(kind):
    """Every field an element of `kind` can have: the envelope (with this kind's wording of `def`) plus its own."""
    env = dict(ENVELOPE)
    if KINDS[kind].get("def"):
        env["def"] = dict(ENVELOPE["def"], desc=KINDS[kind]["def"])
    return dict(env, **KINDS[kind]["fields"])

LIFECYCLE_FIELDS = {"retain": "str", "delete": ("hard", "soft", "anonymize", "archive", "never"),
                    "migrate": "str", "stock": "str"}
PROP_FIELDS = {"type", "def", "unique", "immutable", "pii", "derived"}
TRIGGER_KEYS = ("enters", "done", "every", "after", "mode")
DURATION = re.compile(r"^(\d+(?:\.\d+)?)\s*(ms|s|sec|m|min|h|d|w|秒|分钟|小时|天|周)$")
DURATION_SECONDS = {"ms": 0.001, "s": 1, "sec": 1, "秒": 1, "m": 60, "min": 60, "分钟": 60, "h": 3600, "小时": 3600,
                    "d": 86400, "天": 86400, "w": 604800, "周": 604800}
EMPTY_OK = {"depends_on"}   # required, but [] is a meaningful answer
TYPE_EXPR = re.compile(r"^(\[)?([A-Za-z_][\w]*)(\])?(\?)?$")
NAMED_ID = re.compile(r"^[A-Za-z_][\w.-]*$")
XREF = re.compile(r"^[a-z][a-z0-9_-]*\.[A-Za-z_][\w.-]*$")          # "system.contract"
SYSTEM_ID = re.compile(r"^[a-z][a-z0-9_-]*$")
CODE_NAME = re.compile(r"^[A-Za-z_]\w*$")          # property and parameter names: they are names in code
STATE_ID = re.compile(r"^[A-Za-z_][\w-]*$")         # state names: code names, or values such as in-progress
ISO_DATE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")
CRON_FIELD = re.compile(r"^[\d*,/\-]+$")
CRON_LIMITS = (("分钟", 0, 59), ("小时", 0, 23), ("日", 1, 31), ("月", 1, 12), ("星期", 0, 7))
TOP_LEVEL = {"metamodel", "kernel", "dimensions", "log", "check"}
COMMAND_STAGES = ("fast", "stop", "ci")
LOOP_RUN_COMMANDS = ("none", "fast", "stop", "ci", "all")
# the checker settings (`check`) are not part of the model; the ones that decide what the model's own tools write
CHECK_FIELDS = {"view": F("enum", choices=("full", "compact"),
                          desc="KERNEL.md 写成哪一种：full 完整（默认）· compact 紧凑（去掉来源列、重复的术语、流程图、变更记录；"
                               "视图超过 24 KB 时用它）。render --write、工作台保存和检查器核对“视图过期”都按它")}

# ================================================================ helpers


def _dir_prefix(p):
    """Normalize a repo-relative path or glob to its static directory prefix ('.' for repo root, '' for empty)."""
    raw = str(p if p is not None else "").strip().replace("\\", "/")
    if not raw:
        return ""
    if raw in (".", "./"):
        return "."
    s = norm_path(raw)
    if not s:
        return ""
    if s == ".":
        return "."
    parts = [seg for seg in s.rstrip("/").split("/") if seg and seg != "."]
    static = []
    for seg in parts:
        if any(ch in seg for ch in "*?["):
            break
        static.append(seg)
    return "/".join(static) if static else "."


def dirs_overlap(a, b):
    """Do two repo-relative paths (or directory globs like `internal/**`) overlap by path segment?"""
    pa, pb = _dir_prefix(a), _dir_prefix(b)
    if not pa or not pb:
        return False
    if pa == "." or pb == ".":
        return True
    return pa == pb or pa.startswith(pb + "/") or pb.startswith(pa + "/")


def _is_valid_timeout(v):
    return not isinstance(v, bool) and isinstance(v, (int, float)) and math.isfinite(v) and v > 0


def normalize_command(raw, default_name="", default_when="stop", allow_str=True):
    """Normalize a command entry (string when `allow_str`, or {name, run, when, timeout}) into a command dict, or None."""
    if allow_str and isinstance(raw, str):
        run = raw.strip()
        return {"name": default_name or run, "run": run, "when": default_when} if run else None
    if isinstance(raw, dict):
        run = raw.get("run")
        if not isinstance(run, str) or not run.strip():
            return None
        run = run.strip()
        nm = raw.get("name")
        name = nm.strip() if isinstance(nm, str) and nm.strip() else (default_name or run)
        when = raw.get("when")
        when = when if isinstance(when, str) and when in COMMAND_STAGES else default_when
        out = {"name": name, "run": run, "when": when}
        to = raw.get("timeout")
        if _is_valid_timeout(to):
            out["timeout"] = to
        return out
    return None


def _validate_command_fields(item, where, out):
    nm = item.get("name")
    if nm is not None and (not isinstance(nm, str) or not nm.strip()):
        out.append(find("错误", "M4 类型不符", f"{where}.name", "`name` 应是非空字符串"))
    when = item.get("when")
    if when is not None and (not isinstance(when, str) or when not in COMMAND_STAGES):
        out.append(find("错误", "M5 取值越界", f"{where}.when", f"`when` = {when!r} 不在 {' | '.join(COMMAND_STAGES)} 里"))
    to = item.get("timeout")
    if to is not None and not _is_valid_timeout(to):
        out.append(find("错误", "M4 类型不符", f"{where}.timeout", "`timeout` 应是有限正数（秒）"))


def validate_check_section(chk, out, check_ignore_escape=False):
    """Validate optional `check` settings shared by single-kernel files and system maps."""
    ign = chk.get("ignore")
    if ign is not None and not (isinstance(ign, (str, list)) and all(isinstance(x, str) and x.strip() for x in as_list(ign))):
        out.append(find("错误", "M4 类型不符", "check.ignore", "`check.ignore` 应是一个路径或路径列表"))
    elif check_ignore_escape and any(path_escapes(x) for x in as_list(ign)):
        out.append(find("错误", "M4 类型不符", "check.ignore", "`check.ignore` 应是仓库内的相对路径"))
    view = chk.get("view")
    if view is not None and not isinstance(view, str):
        out.append(find("错误", "M4 类型不符", "check.view", "`check.view` 应是 full 或 compact"))
    elif view is not None and view not in CHECK_FIELDS["view"]["choices"]:
        out.append(find("错误", "M5 取值越界", "check.view", f"`check.view` = {view!r} 不在 {' | '.join(CHECK_FIELDS['view']['choices'])} 里"))
    cmds = chk.get("commands")
    if cmds is not None:
        if not isinstance(cmds, list):
            out.append(find("错误", "M4 类型不符", "check.commands", "`check.commands` 应是命令列表（每项为 {name, run, when?}）"))
        else:
            for idx, item in enumerate(cmds):
                where = f"check.commands[{idx}]"
                if not isinstance(item, dict) or not isinstance(item.get("run"), str) or not item["run"].strip():
                    out.append(find("错误", "M4 类型不符", where, "每条命令应是包含非空字符串 `run` 的表"))
                    continue
                _validate_command_fields(item, where, out)
    acmd = chk.get("acceptance_cmd")
    if acmd is not None:
        if isinstance(acmd, str):
            if not acmd.strip():
                out.append(find("错误", "M4 类型不符", "check.acceptance_cmd", "`check.acceptance_cmd` 不能为空字符串"))
        elif isinstance(acmd, dict):
            if not isinstance(acmd.get("run"), str) or not acmd["run"].strip():
                out.append(find("错误", "M4 类型不符", "check.acceptance_cmd", "`check.acceptance_cmd` 表必须包含非空字符串 `run`"))
            _validate_command_fields(acmd, "check.acceptance_cmd", out)
        else:
            out.append(find("错误", "M4 类型不符", "check.acceptance_cmd", "`check.acceptance_cmd` 应是命令字符串或 {run, name?, when?, timeout?} 表"))
    loop = chk.get("loop")
    if loop is not None:
        if not isinstance(loop, dict):
            out.append(find("错误", "M4 类型不符", "check.loop", "`check.loop` 应是表"))
        else:
            rc = loop.get("run_commands")
            if rc is not None and not isinstance(rc, bool):
                if not isinstance(rc, str) or rc not in LOOP_RUN_COMMANDS:
                    out.append(find("错误", "M5 取值越界", "check.loop.run_commands",
                                    f"`run_commands` = {rc!r} 应是布尔值或 {' | '.join(LOOP_RUN_COMMANDS)}"))
            scope = loop.get("scope")
            if scope is not None and (not isinstance(scope, str) or scope not in ("all", "changed")):
                out.append(find("错误", "M5 取值越界", "check.loop.scope", f"`scope` = {scope!r} 应是 all 或 changed"))
            mr = loop.get("max_rounds")
            if mr is not None and (isinstance(mr, bool) or not isinstance(mr, int) or mr < 0):
                out.append(find("错误", "M4 类型不符", "check.loop.max_rounds", "`max_rounds` 应是非负整数"))
            base = loop.get("base")
            if base is not None and (not isinstance(base, str) or not base.strip()):
                out.append(find("错误", "M4 类型不符", "check.loop.base", "`base` 应是非空字符串"))
    limits = chk.get("limits")
    if limits is not None:
        if not isinstance(limits, dict):
            out.append(find("错误", "M4 类型不符", "check.limits", "`check.limits` 应是表"))
        else:
            mfl = limits.get("max_file_lines")
            if mfl is not None and (isinstance(mfl, bool) or not isinstance(mfl, int) or mfl < 1):
                out.append(find("错误", "M4 类型不符", "check.limits.max_file_lines", "`max_file_lines` 应是正整数"))
            exc = limits.get("exclude")
            if exc is not None and not (isinstance(exc, (str, list)) and all(isinstance(x, str) and x.strip() for x in as_list(exc))):
                out.append(find("错误", "M4 类型不符", "check.limits.exclude", "`exclude` 应是一个路径或路径列表"))
            mm = limits.get("max_acceptance_mocks")
            if mm is not None and mm is not False and (isinstance(mm, bool) or not isinstance(mm, int) or mm < 0):
                out.append(find("错误", "M4 类型不符", "check.limits.max_acceptance_mocks", "`max_acceptance_mocks` 应是非负整数或 false"))
    guards = chk.get("guards")
    if guards is not None:
        if not isinstance(guards, dict):
            out.append(find("错误", "M4 类型不符", "check.guards", "`check.guards` 应是表"))
        else:
            forbid = guards.get("forbid")
            if forbid is not None and not (isinstance(forbid, list) and all(isinstance(x, str) and x.strip() for x in forbid)):
                out.append(find("错误", "M4 类型不符", "check.guards.forbid", "`forbid` 应是非空字符串列表"))
            custom = guards.get("custom")
            if custom is not None:
                if not isinstance(custom, list):
                    out.append(find("错误", "M4 类型不符", "check.guards.custom", "`custom` 应是 {name, pattern} 列表"))
                else:
                    for idx, item in enumerate(custom):
                        if not isinstance(item, dict) or not isinstance(item.get("name"), str) or not item["name"].strip() \
                                or not isinstance(item.get("pattern"), str) or not item["pattern"].strip():
                            out.append(find("错误", "M4 类型不符", f"check.guards.custom[{idx}]", "每条自定义守卫应包含非空字符串 `name` 和 `pattern`"))
    ct = chk.get("check_tests")
    if ct is not None and not isinstance(ct, bool):
        out.append(find("错误", "M4 类型不符", "check.check_tests", "`check.check_tests` 应是布尔值"))


def _norm_pat(p):
    """Normalize a match pattern, keeping '.' and './' as repo-root sentinel '.'."""
    raw = str(p if p is not None else "").strip().replace("\\", "/")
    if raw in (".", "./"):
        return "."
    return norm_path(raw)


def _glob_match(rel, pat):
    """Match normalized posix path `rel` against glob `pat` where `**` matches 0+ path segments."""
    if fnmatch.fnmatch(rel, pat):
        return True
    trailing_dir = pat.endswith("/")
    pparts = [seg for seg in pat.rstrip("/").split("/") if seg]
    if trailing_dir:
        pparts += ["*", "**"]
    rparts = rel.split("/")

    def expand(st):
        out = set(st)
        changed = True
        while changed:
            changed = False
            for i in list(out):
                if i < len(pparts) and pparts[i] == "**" and (i + 1) not in out:
                    out.add(i + 1)
                    changed = True
        return out

    states = expand({0})
    for seg in rparts:
        nxt = set()
        for i in states:
            if i >= len(pparts):
                continue
            if pparts[i] == "**":
                nxt.add(i)
            elif fnmatch.fnmatchcase(seg, pparts[i]):
                nxt.add(i + 1)
        states = expand(nxt)
        if not states:
            return False
    return len(pparts) in states


def path_match(rel, pat):
    return path_matches(rel, pat)


def any_match(rel, pats):
    return any(path_match(rel, p) for p in pats or [])


def norm_path(p):
    """A repo-relative posix path: whitespace stripped, backslashes become "/", a leading "./" and "/" dropped
    (repeatedly), "//" and "/./" collapsed. A trailing "/" stays: it marks a directory."""
    s = str(p if p is not None else "").strip().replace("\\", "/")
    s = re.sub(r"/{2,}", "/", s)
    while True:
        if s.startswith("./"):
            s = s[2:]
        elif s.startswith("/"):
            s = s[1:]
        else:
            break
    while "/./" in s:
        s = s.replace("/./", "/")
    return s


def path_matches(rel, pattern):
    """Is `rel` the file `pattern` names, inside the directory it names (by path segment), or matched by its glob?
    Both sides are normalized and the match is by path segment: `gen` matches `gen/a.ts` but not `generator.ts`."""
    rel, pat = norm_path(rel), _norm_pat(pattern)
    if not rel or not pat:
        return False
    if pat == ".":
        return rel != ".." and not rel.startswith("../")
    if any(ch in pat for ch in "*?["):
        return _glob_match(rel, pat)
    return rel == pat or rel.startswith(pat.rstrip("/") + "/")


def anchor_path(a):
    """The normalized path half of an anchor ("path" or "path::Symbol")."""
    return norm_path(a.split("::", 1)[0]) if a and isinstance(a, str) else ""


def anchor_symbol(a):
    return a.split("::", 1)[1] if a and "::" in a else ""


def as_list(v):
    if v is None:
        return []
    return list(v) if isinstance(v, list) else [v]


def find(sev, code, where, msg, fix=""):
    return {"level": sev, "code": code, "where": where, "message": msg, "fix": fix}


class ModelError(Exception):
    pass


# ================================================================ loading


def spec_format(path):
    return "yaml" if path.endswith((".yaml", ".yml")) else "toml"


def _drop_nulls(v):
    """`key:` with nothing after it (or `~`, `null`) means the field is not written, as in TOML."""
    if isinstance(v, dict):
        return {k: _drop_nulls(x) for k, x in v.items() if x is not None}
    if isinstance(v, list):
        return [_drop_nulls(x) for x in v]
    return v


def blank_text(text):
    """True when a kernel file holds nothing but blank lines and comments."""
    return not any(x.strip() and not x.strip().startswith("#") for x in text.splitlines())


def parse_spec_text(text, name):
    """Kernel file text -> dict. YAML or TOML by file name."""
    if blank_text(text):
        raise ModelError(f"{name} 是空的：从技能的 assets/kernel.template.yaml 开始填，"
                         "或运行 kernel_studio.py 在网页里从零建一个")
    if spec_format(name) == "yaml":
        try:
            data = kernel_yaml.load(text)
        except kernel_yaml.YamlError as e:
            raise ModelError(f"{name}：无法解析：{e}")
        if data is None:
            return {}
        if not isinstance(data, dict):
            raise ModelError(f"{name}：顶层应是一张表（metamodel、kernel、module……）")
        return _drop_nulls(data)
    if tomllib is None:
        raise ModelError(f"读 {name} 需要 Python 3.11+（tomllib）；或者把它转成 kernel.yaml")
    try:
        return tomllib.loads(text)
    except Exception as e:  # tomllib.TOMLDecodeError
        raise ModelError(f"{name}：无法解析：{e}")


def spec_candidates(root):
    """The kernel files present at `root`. More than one is an error: a kernel has one source."""
    found = [f for f in SPEC_FILES if os.path.isfile(os.path.join(root, f))]
    if len(found) > 1:
        raise ModelError(f"同时有 {' 和 '.join(found)}：内核只能有一个来源。删掉其中一个"
                         "（kernel_model.py convert 会把 kernel.toml 转成 kernel.yaml 并删掉它）")
    return found


def read_spec(root, spec_path=None):
    """Return (data, relpath, legacy) for kernel.yaml / kernel.toml, or a legacy ```toml kernel-spec
    block in KERNEL.md."""
    cands = [spec_path] if spec_path else [os.path.join(root, f) for f in spec_candidates(root)] + \
        [os.path.join(root, VIEW_FILE)]
    for c in cands:
        if not c or not os.path.isfile(c):
            continue
        with open(c, encoding="utf-8") as f:
            text = f.read()
        if c.endswith(".md"):
            m = LEGACY_BLOCK.search(text)
            if not m:
                if spec_path:
                    raise ModelError(f"{c} 里没有 ```toml kernel-spec 代码块")
                continue
            if tomllib is None:
                raise ModelError("读旧格式的规格需要 Python 3.11+（tomllib）")
            try:
                data = tomllib.loads(m.group(1))
            except Exception as e:
                raise ModelError(f"{c}：无法解析：{e}")
        else:
            data = parse_spec_text(text, c)
        return data, os.path.relpath(c, root), "metamodel" not in data
    raise ModelError(f"找不到内核：在仓库根目录放 {SPEC_FILE}（按元模型填写），见技能的 assets/kernel.template.yaml；"
                     "也可以运行 kernel_studio.py 在网页里从零建一个")


def file_hash(path):
    try:
        with open(path, "rb") as f:
            return hashlib.sha256(f.read()).hexdigest()
    except OSError:
        return ""


class Model:
    """A parsed kernel file (kernel.yaml or kernel.toml): elements by id, plus everything derived from them."""

    def __init__(self, data, src=SPEC_FILE):
        self.data, self.src = data, src
        self.kernel = data.get("kernel", {}) if isinstance(data.get("kernel"), dict) else {}
        self.dims = data.get("dimensions", {}) if isinstance(data.get("dimensions"), dict) else {}
        self.check = data.get("check", {}) if isinstance(data.get("check"), dict) else {}
        self.log = data.get("log", []) if isinstance(data.get("log"), list) else []
        self._view_cache = {}                  # view mode -> rendered KERNEL.md text (see render_view)
        self.of = {k: {} for k in KINDS}       # kind -> id -> body
        self.kind_of = {}                      # id -> kind
        for kind in KINDS:
            table = data.get(kind, {})
            if isinstance(table, dict):
                for eid, body in table.items():
                    if isinstance(body, dict):
                        self.of[kind][eid] = body
                        self.kind_of.setdefault(eid, kind)

    # ------------------------------------------------ accessors
    def el(self, eid):
        k = self.kind_of.get(eid)
        return (k, self.of[k][eid]) if k else (None, None)

    def get(self, kind, eid):
        return self.of[kind].get(eid, {})

    def module_paths(self, mid):
        return as_list(self.get("module", mid).get("paths"))

    def deps(self, mid):
        return as_list(self.get("module", mid).get("depends_on"))

    def can_depend(self, a, b):
        return not a or not b or a == b or "*" in self.deps(a) or b in self.deps(a)

    def props(self, oid):
        return self.get("object", oid).get("props", {}) or {}

    def prop_type(self, oid, prop):
        p = self.props(oid).get(prop)
        return p.get("type") if isinstance(p, dict) else p

    def writes_in(self, mid):
        m = self.get("machine", mid)
        return as_list(m.get("writes_in")) or self.module_paths(self.get("object", m.get("object")).get("module"))

    def transitions(self, mid):
        out = []
        for t in as_list(self.get("machine", mid).get("transitions")):
            if isinstance(t, dict):
                out.append((as_list(t.get("from")), t.get("to"), t.get("by")))
        return out

    def transitions_by(self, aid):
        return [(m, fr, to) for m in self.of["machine"] for fr, to, by in self.transitions(m) if by == aid]

    def action_kind(self, aid):
        """'mutate' (default), 'read', 'route', or 'orchestrate'."""
        return self.get("action", aid).get("kind") or "mutate"

    def mutates(self, aid):
        """Does the action change the system's data: create, delete, transition or write a property?"""
        a = self.get("action", aid)
        return bool(as_list(a.get("creates")) or as_list(a.get("deletes")) or as_list(a.get("writes"))
                    or self.transitions_by(aid))

    def has_effect(self, aid):
        """Data changes, or effects outside: calling a dependency (send a message, charge a card), emitting an event.
        These are what doing it twice would repeat. A read-only action (`kind: read`) without mutations or emits has no
        side effect to protect with atomic / idempotent_by."""
        a = self.get("action", aid)
        if self.mutates(aid) or bool(as_list(a.get("emits"))):
            return True
        return a.get("kind") != "read" and bool(as_list(a.get("calls")))

    def scenarios_of(self, aid):
        """Scenario ids whose `steps` include `aid`, in natural order."""
        return [sid for sid in sorted(self.of["scenario"], key=natural_key)
                if aid in as_list(self.get("scenario", sid).get("steps"))]

    def scenario_examples(self, sid):
        """Examples verifying scenario `sid`: its explicit `examples` when written, else every `ok` example whose
        `when` is among its `steps`."""
        s = self.get("scenario", sid)
        explicit = [eid for eid in as_list(s.get("examples")) if eid in self.of["example"]]
        if explicit:
            return explicit
        steps = set(as_list(s.get("steps")))
        return [eid for eid in sorted(self.of["example"], key=natural_key)
                if self.get("example", eid).get("outcome", "ok") == "ok" and self.get("example", eid).get("when") in steps]

    def failure_entries(self, mid):
        """Failures that leave an object in a state of `mid`: [(from-states, to, action, failure)]."""
        out = []
        for fid, f in self.of["failure"].items():
            st = self.state(f.get("leaves"))
            if not st or st[0] != mid:
                continue
            for aid in as_list(f.get("during")):
                if aid in self.of["action"]:
                    frs = sorted({x for m, fr, _ in self.transitions_by(aid) if m == mid for x in fr})
                    out.append((frs, st[1], aid, fid))
        return out

    def machine_of(self, oid, prop):
        """The machine whose state lives in oid.prop, or None."""
        for mid, m in self.of["machine"].items():
            if m.get("object") == oid and m.get("field") == prop:
                return mid
        return None

    def state(self, ref):
        """'Machine.state' -> (machine, state, object), or None when it does not name a machine."""
        if isinstance(ref, str) and "." in ref:
            mid, _, st = ref.partition(".")
            if mid in self.of["machine"]:
                return mid, st, self.get("machine", mid).get("object")
        return None

    def state_condition(self, rid):
        """A rule's state condition -> (machine, [states], object), or None when it has none (or a broken one)."""
        sts = [self.state(w) for w in as_list(self.get("rule", rid).get("when"))]
        if not sts or any(x is None for x in sts) or len({x[0] for x in sts}) != 1:
            return None
        return sts[0][0], [x[1] for x in sts], sts[0][2]

    def entering(self, mid, states):
        """Transitions that move an object into one of `states` from outside them: [(from, to, by)]."""
        return [(fr, to, by) for fr, to, by in self.transitions(mid)
                if to in states and not (fr and set(fr) <= set(states))] + self.creating(mid, states)

    def creating(self, mid, states):
        """Actions that create the machine's object in an initial state among `states`: [([], to, by)].
        Creation enters from nowhere, so the from-list is empty."""
        m = self.get("machine", mid)
        init = [x for x in as_list(m.get("initial")) if x in states]
        return [([], to, aid) for aid, a in self.of["action"].items() if m.get("object") in as_list(a.get("creates"))
                for to in init]

    def entering_all(self, mid, states):
        """Every way into `states` from outside: transitions, and failures that leave the object there.
        [(from, to, action, failure or None)]"""
        return [(fr, to, by, None) for fr, to, by in self.entering(mid, states)] + \
            [(fr, to, by, fid) for fr, to, by, fid in self.failure_entries(mid)
             if to in states and not (fr and set(fr) <= set(states))]

    def threats(self, rid):
        """Actions that could make an invariant false, because they change what it constrains -> {action: [why]}.
        Guards and authz rules have none: they are checked once, at an action's entry."""
        r = self.get("rule", rid)
        if r.get("kind") != "invariant":
            return {}
        acts, out = self.of["action"], {}

        def add(aid, why):
            if aid in acts and why not in out.setdefault(aid, []):
                out[aid].append(why)

        def each(field, value):
            return [a for a, b in acts.items() if value in as_list(b.get(field))]

        def touch_object(o, why_prefix=""):
            for a in each("creates", o):
                add(a, f"{why_prefix}创建 {o}")
            for a in each("deletes", o):
                add(a, f"{why_prefix}删除 {o}")
            for pn in self.props(o):
                mid = self.machine_of(o, pn)
                if mid:
                    for _, _, by in self.transitions(mid):
                        add(by, f"迁移 {mid}")
                    for _, to, by, fid in self.failure_entries(mid):
                        add(by, f"失败 {fid} 时停在 {mid}.{to}")
                else:
                    for a in each("writes", f"{o}.{pn}"):
                        add(a, f"写 {o}.{pn}")

        for ref in as_list(r.get("on")):
            if not isinstance(ref, str):
                continue
            o, _, pn = ref.partition(".")
            if o not in self.of["object"]:
                continue
            if not pn:
                touch_object(o)
                for po in self.of["object"]:          # a composed part: changing its owner's list adds or drops it
                    for qn in self.props(po):
                        if parse_type(self.prop_type(po, qn) or "")[0] == o and not self.link_via(po, qn):
                            for a in each("writes", f"{po}.{qn}"):
                                add(a, f"写 {po}.{qn}")
                continue
            for a in each("creates", o):
                add(a, f"创建 {o}")
            mid = self.machine_of(o, pn)
            if mid:
                for _, _, by in self.transitions(mid):
                    add(by, f"迁移 {mid}")
                for _, to, by, fid in self.failure_entries(mid):
                    add(by, f"失败 {fid} 时停在 {mid}.{to}")
            for a in each("writes", ref):
                add(a, f"写 {ref}")
            part = parse_type(self.prop_type(o, pn) or "")[0]
            if part in self.of["object"] and not self.link_via(o, pn):   # Order.lines changes when an OrderLine does
                touch_object(part)
        sc = self.state_condition(rid)
        if sc:
            mid, states, o = sc
            for fr, to, by, fid in self.entering_all(mid, states):
                add(by, f"失败 {fid} 时让 {o} 停在 {to}" if fid else f"创建 {o}" if not fr else f"让 {o} 进入 {to}")
            for ref in as_list(r.get("present")) + as_list(r.get("absent")):
                for a in each("writes", ref):
                    add(a, f"写 {ref}")
        return {a: out[a] for a in sorted(out, key=lambda x: list(acts).index(x))}

    def link_via(self, oid, pn):
        """The link carried by oid.pn (a reference to another object, not a composed part), or None."""
        for lid, ln in self.of["link"].items():
            if ln.get("via") == pn and oid in (ln.get("from"), ln.get("to")):
                return lid
        return None

    def open_decisions(self):
        return [q for q, d in self.of["decision"].items() if not d.get("chosen")]

    def affected(self, qid):
        """What a decision affects: its own record, every element pending on it, every dimension waiting for it."""
        out = set(as_list(self.get("decision", qid).get("affects")))
        out |= {eid for els in self.of.values() for eid, b in els.items() if qid in as_list(b.get("pending"))}
        out |= {k for k, v in self.dims.items() if isinstance(v, dict) and qid in as_list(v.get("pending"))}
        return sorted(out, key=natural_key)

    def source(self, body):
        return body.get("source", "inferred")

    def acceptance_dir(self):
        val = self.kernel.get("acceptance")
        if not isinstance(val, str) or not val.strip():
            return "tests/acceptance/"
        raw = val.strip().replace("\\", "/")
        return "." if raw in (".", "./") else val.strip()

    def acceptance_overlap_modules(self):
        """Non-kernel module ids whose paths overlap `kernel.acceptance` (e.g. Go `acceptance: internal/`)."""
        acc = self.acceptance_dir()
        if not _dir_prefix(acc):
            return []
        hits = []
        for mid, m in self.of["module"].items():
            if m.get("kind") == "kernel":
                continue
            for p in as_list(m.get("paths")):
                if isinstance(p, str) and dirs_overlap(acc, p):
                    hits.append(mid)
                    break
        return hits

    def acceptance_test_only_paths(self):
        """When `kernel.acceptance` overlaps non-kernel modules, only test files inside it are kernel-owned."""
        acc = _norm_pat(self.acceptance_dir())
        return [acc] if acc and self.acceptance_overlap_modules() else []

    def acceptance_cmd(self):
        """Normalized optional `check.acceptance_cmd` (default stage: ci), or None."""
        return normalize_command(self.check.get("acceptance_cmd"), default_name="验收测试", default_when="ci")

    def kernel_paths(self):
        """Human-owned paths (normalized): kernel modules, [kernel] guard, dedicated acceptance dirs, contract sources.
        When `kernel.acceptance` overlaps non-kernel modules (co-located tests such as Go `internal/`), it is moved to
        `acceptance_test_only_paths()` so only test files inside it are locked, not co-located business code.
        A contract source inside a non-kernel module (branch or shared) is flesh and stays open, unless the
        contract says `locked: true`; `locked: false` never locks."""
        out = []
        flesh = []
        for mid, m in self.of["module"].items():
            if m.get("kind") == "kernel":
                out += [_norm_pat(x) for x in as_list(m.get("paths")) if isinstance(x, str)]
            else:
                flesh += [_norm_pat(x) for x in as_list(m.get("paths")) if isinstance(x, str)]
        out += [_norm_pat(x) for x in as_list(self.kernel.get("guard")) if isinstance(x, str)]
        if not self.acceptance_overlap_modules():
            out.append(_norm_pat(self.acceptance_dir()))
        for c in self.of["contract"].values():
            if c.get("spec"):
                sp = anchor_path(c["spec"])
                locked = c.get("locked")
                if locked is True or (locked is not False and not any_match(sp, flesh)):
                    out.append(sp)
        seen, res = set(), []
        for p in out:
            if p and p not in seen:
                seen.add(p)
                res.append(p)
        return res

    def check_ignore(self):
        """check.ignore: a path or a list of paths the checkers skip everywhere (archive/, fixtures/, generated
        dirs), normalized. Anything else yields nothing (validate reports it as M4)."""
        return [_norm_pat(x) for x in as_list(self.check.get("ignore")) if isinstance(x, str) and _norm_pat(x)]

    def ignored(self, rel):
        """Does a check.ignore pattern name this file or a directory holding it (by path segment)?"""
        return any(path_matches(rel, p) for p in self.check_ignore())

    def view_mode(self):
        """check.view: "full" (default) or "compact": the form KERNEL.md is written and checked in."""
        return "compact" if self.check.get("view") == "compact" else "full"

    def element_anchor(self, eid):
        """The normalized anchor path of any element id ("" when it has none, None when there is no such element)."""
        k, b = self.el(eid)
        if not k:
            return None
        a = b.get("anchor")
        if not a and k == "failure":
            a = b.get("error")
        return anchor_path(a) if isinstance(a, str) else ""

    def type_names(self):
        return set(BASE_TYPES) | set(self.of["value"]) | set(self.of["object"]) | set(self.of["machine"])

    def dimension_status(self):
        """K -> (status, detail). status: 已定 · 部分待决 · 不适用 · 待决 · 缺失."""
        carriers = {k: [] for k, _, _ in DIMENSIONS}
        for kind, els in self.of.items():
            for eid, b in els.items():
                if b.get("term") or kind == "glossary":
                    carriers["K1"].append(eid)
                if kind in ("value", "object", "link"):
                    carriers["K2"].append(eid)
                if kind == "module":
                    carriers["K3"].append(eid)
                if kind == "machine":
                    carriers["K4"].append(eid)
                if kind == "rule" and b.get("kind") in ("invariant", "guard"):
                    carriers["K5"].append(eid)
                if kind == "role" or (kind == "rule" and b.get("kind") == "authz") or \
                        (kind == "object" and (b.get("owner") or b.get("tenant") or b.get("readers"))) or \
                        (kind == "action" and b.get("actors")):
                    carriers["K6"].append(eid)
                if kind == "action" and (any(x in b for x in ("atomic", "idempotent_by", "concurrency")) or
                                         any(isinstance(t, dict) and "mode" in t for t in as_list(b.get("triggers")))):
                    carriers["K7"].append(eid)
                if kind == "failure":
                    carriers["K8"].append(eid)
                if kind == "contract":
                    carriers["K9"].append(eid)
                if kind == "dependency":
                    carriers["K10"].append(eid)
                if kind == "object" and (b.get("lifecycle") or "persisted" in b):
                    carriers["K11"].append(eid)
                if kind == "quality" or (kind == "object" and any(isinstance(p, dict) and p.get("pii")
                                                                   for p in (b.get("props") or {}).values()
                                                                   if isinstance(b.get("props"), dict))):
                    carriers["K12"].append(eid)
                if kind == "example":
                    carriers["K13"].append(eid)
        out = {}
        for k, _, _ in DIMENSIONS:
            decl = self.dims.get(k, {}) if isinstance(self.dims.get(k), dict) else {}
            na, pend = decl.get("na"), as_list(decl.get("pending"))
            els = carriers[k]
            # K1 is carried by every element's term; only open questions about words themselves count there
            own = [e for e in els if self.kind_of.get(e) == "glossary"] if k == "K1" else els
            el_pend = sorted({q for e in own for q in as_list(self.el(e)[1].get("pending"))})
            if els:
                qs = sorted(set(pend) | set(el_pend))
                out[k] = ("部分待决", qs, els) if qs else ("已定", [], els)
            elif na:
                out[k] = ("不适用", na, els)
            elif pend:
                out[k] = ("待决", pend, els)
            else:
                out[k] = ("缺失", None, els)
            out[k] = out[k] + (bool(na),)
        return out


def load(root, spec_path=None):
    """Return (Model or None, legacy_spec or None, src). Raises ModelError when nothing usable is found."""
    data, src, legacy = read_spec(root, spec_path)
    if legacy:
        return None, data, src
    return Model(data, src), None, src


# ================================================================ validation


def check_value(f, v, where, out, field_name):
    """Shape check for one field value. Returns the normalized value (lists for list types) or None."""
    t = f["type"]
    if t in ("str", "prop", "state", "anchor", "ref"):
        if not isinstance(v, str) or not v.strip():
            out.append(find("错误", "M4 类型不符", where, f"`{field_name}` 应是非空字符串"))
            return None
        return v
    if t == "xref":
        if not isinstance(v, str) or not XREF.match(v):
            out.append(find("错误", "M4 类型不符", where, f"`{field_name}` 应写成 `系统.契约`（系统编号小写，如 billing.billing_api）",
                            "系统编号见系统地图的 systems；契约是那个系统自己内核里的契约编号"))
            return None
        return v
    if t == "bool":
        if not isinstance(v, bool):
            out.append(find("错误", "M4 类型不符", where, f"`{field_name}` 应是 true 或 false"))
            return None
        return v
    if t == "enum":
        if v not in f["choices"]:
            out.append(find("错误", "M5 取值越界", where, f"`{field_name}` = {v!r} 不在 {' | '.join(f['choices'])} 里"))
            return None
        return v
    if t == "key":   # one property, or a composite: kept as written so a single key stays a plain string
        vals = as_list(v)
        if not vals or not all(isinstance(x, str) and x.strip() for x in vals) or len(set(vals)) != len(vals):
            out.append(find("错误", "M4 类型不符", where, f"`{field_name}` 应是一个属性名，或不重复的属性名列表"))
            return None
        return v
    if t in ("strs", "refs", "anchors", "paths", "on", "props", "any", "exposes", "stateset"):
        vals = as_list(v)
        if not all(isinstance(x, str) and x.strip() for x in vals):
            out.append(find("错误", "M4 类型不符", where, f"`{field_name}` 应是字符串列表"))
            return None
        return vals
    if t in ("typed", "states", "options"):
        if not isinstance(v, dict):
            out.append(find("错误", "M4 类型不符", where, f"`{field_name}` 应是表（名字 = 值）"))
            return None
        return v
    if t == "transitions":
        if not isinstance(v, list) or not all(isinstance(x, dict) for x in v):
            out.append(find("错误", "M4 类型不符", where, "`transitions` 应是 [{from, to, by}, ...]"))
            return None
        return v
    if t == "triggers":
        if not isinstance(v, list) or not all(isinstance(x, dict) for x in v):
            out.append(find("错误", "M4 类型不符", where, "`triggers` 应是 [{enters | done | every, after, mode}, ...]"))
            return None
        return v
    if t == "scalar":
        if not isinstance(v, (str, int, float, bool)) or (isinstance(v, str) and not v.strip()):
            out.append(find("错误", "M4 类型不符", where, f"`{field_name}` 应是一个值：文本、数或 true / false"))
            return None
        return v
    if t == "lifecycle":
        if not isinstance(v, dict):
            out.append(find("错误", "M4 类型不符", where, "`lifecycle` 应是表 {retain, delete, migrate, stock}"))
            return None
        return v
    return v


def validate(model):
    """All findings for a model: 错误 (malformed), 缺口 (incomplete), 提示."""
    out = []
    M = model
    data = M.data
    if is_map(data):
        return validate_map(M)

    # ---------------- M: shape
    if data.get("metamodel") != METAMODEL:
        out.append(find("错误", "M0 版本", "metamodel", f"需要 metamodel = {METAMODEL}"))
    for k in data:
        if k == "systems":
            out.append(find("错误", "M4 类型不符", k, "`systems` 应是非空表（系统编号 = {def, path}）：它只写在系统地图里，系统地图不放元素",
                            "单个系统的内核不写 systems；要多个系统，就在仓库根放一张只有 systems 的地图"))
        elif k not in KINDS and k not in TOP_LEVEL:
            out.append(find("错误", "M1 未知种类", k, f"元模型里没有 `{k}`；可用的种类：{', '.join(KINDS)}",
                            "术语表条目的种类叫 glossary：把 term 改成 glossary" if k == "term" else
                            "把内容放进已有种类；放不进去的，要么是肉体，要么是一个待决问题（decision）"))
    for k in ("kernel", "dimensions", "check"):
        if k in data and not isinstance(data[k], dict):
            out.append(find("错误", "M4 类型不符", k, f"`{k}` 应是表"))
    validate_check_section(M.check, out)
    for fname, f in HEADER.items():
        if fname in M.kernel:
            nv = check_value(f, M.kernel[fname], f"kernel.{fname}", out, fname)
            if nv is not None and f["type"] in ("strs", "paths"):
                dup = [x for i, x in enumerate(nv) if x in nv[:i]]
                if dup:
                    out.append(find("提示", "C23 冗余", f"kernel.{fname}", f"`{fname}` 里 {', '.join(dict.fromkeys(map(str, dup)))} 写了不止一次",
                                    "删掉重复的"))
        elif f["req"]:
            out.append(find("错误", "M3 缺必填字段", "kernel", f"kernel 下缺 `{fname}`（{f['desc'] or fname}）"))
    for fname in M.kernel:
        if fname not in HEADER:
            out.append(find("错误", "M2 未知字段", "kernel", f"kernel 下没有字段 `{fname}`；可用：{', '.join(HEADER)}"))

    seen_ids = {}
    for kind, spec in KINDS.items():
        table = data.get(kind)
        if table is None:
            continue
        if not isinstance(table, dict):
            out.append(find("错误", "M4 类型不符", kind, f"`{kind}` 应写成 [{kind}.<编号>] 表"))
            continue
        for eid, body in table.items():
            where = f"{kind}.{eid}"
            if not isinstance(body, dict):
                out.append(find("错误", "M4 类型不符", where, "元素应是一张表"))
                continue
            if not re.fullmatch(spec["id"], eid):
                out.append(find("错误", "M6 编号格式", where, f"{spec['label']}的编号应匹配 `{spec['id']}`",
                                {"scenario": "S1、S2……", "rule": "I1、I2……", "failure": "F1……", "quality": "N1……",
                                 "example": "E1……", "decision": "Q1……"}.get(kind, "用代码里的名字，如 Order、pay")))
            if eid in seen_ids and seen_ids[eid] != kind:
                out.append(find("错误", "M7 编号重复", where, f"`{eid}` 已经是一个{KINDS[seen_ids[eid]]['label']}；编号全局唯一"))
            seen_ids.setdefault(eid, kind)
            if eid in BASE_TYPES:
                out.append(find("错误", "M7 编号重复", where, f"`{eid}` 是基础类型名，不能用作编号"))
            fields = fields_of(kind)
            for fname, v in list(body.items()):
                if fname not in fields:
                    out.append(find("错误", "M2 未知字段", where, f"{spec['label']}没有字段 `{fname}`；可用：{', '.join(fields)}",
                                    "元模型之外的内容不进内核：是实现细节就留给肉体，是没想清楚的事就写成 decision"))
                    continue
                nv = check_value(fields[fname], v, where, out, fname)
                if nv is not None:
                    body[fname] = nv
            for fname in spec["required"]:
                if fname not in body or body[fname] in ("", {}) or (body[fname] == [] and fname not in EMPTY_OK):
                    desc = fields[fname]["desc"]
                    out.append(find("错误", "M3 缺必填字段", where, f"缺 `{fname}`" + (f"（{desc}）" if desc else "")))

    # ---------------- M8: references resolve to the right kinds
    def ref_ok(where, fname, rid, kinds):
        if kinds == "*" or kinds is None:
            if rid not in M.kind_of:
                out.append(find("错误", "M8 引用悬空", where, f"`{fname}` 引用了不存在的元素 `{rid}`"))
            return
        if "*" in kinds and rid == "*":
            return
        k = M.kind_of.get(rid)
        if k is None:
            out.append(find("错误", "M8 引用悬空", where, f"`{fname}` 引用了不存在的 `{rid}`（应是{'或'.join(KINDS[x]['label'] for x in kinds if x != '*')}）"))
        elif k not in kinds:
            out.append(find("错误", "M8 引用悬空", where, f"`{fname}` 应引用{'或'.join(KINDS[x]['label'] for x in kinds if x != '*')}，"
                                                          f"但 `{rid}` 是{KINDS[k]['label']}"))

    for kind, els in M.of.items():
        fields = fields_of(kind)
        for eid, b in els.items():
            where = f"{kind}.{eid}"
            for fname, f in fields.items():
                if fname not in b or b[fname] is None:
                    continue
                v = b[fname]
                if f["type"] == "ref":
                    ref_ok(where, fname, v, f["to"])
                elif f["type"] == "refs":
                    for r in as_list(v):
                        ref_ok(where, fname, r, f["to"])
                elif f["type"] == "any":
                    for r in as_list(v):
                        ref_ok(where, fname, r, "*")
                elif f["type"] == "exposes":
                    for r in as_list(v):
                        ref_ok(where, fname, r, ("action", "object"))
                elif f["type"] == "on":
                    for r in as_list(v):
                        check_prop_ref(M, where, fname, r, out, allow_object=True)
                elif f["type"] == "props":
                    for r in as_list(v):
                        check_prop_ref(M, where, fname, r, out, allow_object=False)
                elif f["type"] == "prop":
                    check_prop_ref(M, where, fname, v, out, allow_object=False)
                elif f["type"] == "state":
                    check_state_ref(M, where, fname, v, out)
                elif f["type"] == "stateset":
                    for r in as_list(v):
                        check_state_ref(M, where, fname, r, out)
                elif f["type"] in ("anchor", "anchors", "paths"):
                    for p in as_list(v):
                        if p.startswith("/") or ".." in anchor_path(p).split("/"):
                            out.append(find("错误", "M4 类型不符", where, f"`{fname}` 应是仓库内的相对路径：{p}"))

    # ---------------- per kind: types, interlocks
    for oid, o in M.of["object"].items():
        where = f"object.{oid}"
        props = o.get("props") if isinstance(o.get("props"), dict) else {}
        for pname, p in props.items():
            check_prop(M, oid, pname, p, f"{where}.props.{pname}", out)
        for fname in ("key", "owner", "tenant"):
            for pn in (as_list(o.get(fname)) if props else []):
                if isinstance(pn, str) and pn not in props:
                    out.append(find("错误", "L4 属性引用", where, f"`{fname}` 里的 {pn!r} 不是 {oid} 的属性"))
        if "lifecycle" in o and isinstance(o["lifecycle"], dict):
            for lk, lv in o["lifecycle"].items():
                spec = LIFECYCLE_FIELDS.get(lk)
                if spec is None:
                    out.append(find("错误", "M2 未知字段", where, f"lifecycle 没有字段 `{lk}`；可用：{', '.join(LIFECYCLE_FIELDS)}"))
                elif isinstance(spec, tuple) and lv not in spec:
                    out.append(find("错误", "M5 取值越界", where, f"lifecycle.{lk} = {lv!r} 不在 {' | '.join(spec)} 里"))
            if o.get("persisted") is False:
                out.append(find("提示", "L13 生命周期", where, "对象没有持久化，却写了 lifecycle"))
        anchor_in_module(M, where, o.get("anchor"), o.get("module"), out)

    for aid, a in M.of["action"].items():
        where = f"action.{aid}"
        params = a.get("params") if isinstance(a.get("params"), dict) else {}
        for pname, p in params.items():
            check_prop(M, None, pname, p, f"{where}.params.{pname}", out)
        for oid in as_list(a.get("on")) + as_list(a.get("creates")) + as_list(a.get("deletes")):
            om = M.get("object", oid).get("module")
            if om and not M.can_depend(a.get("module"), om):
                out.append(find("错误", "L5 越界", where, f"动作在模块 {a.get('module')}，作用于模块 {om} 的对象 {oid}，"
                                                         f"但 {a.get('module')} 不可依赖 {om}",
                                "把动作放进能依赖对象所属模块的模块里，或改边界"))
        on = set(as_list(a.get("on")))
        for fname in ("creates", "deletes"):
            for oid in as_list(a.get(fname)):
                if oid in M.of["object"] and oid not in on:
                    out.append(find("错误", "L16 写入", where, f"`{fname}` 里有 {oid}，但 `on` 里没有它",
                                    f"把 {oid} 加进 on：on 是动作碰到的全部对象"))
        for ref in as_list(a.get("writes")):
            oid, _, pn = ref.partition(".")
            if oid not in M.of["object"] or pn not in M.props(oid):
                continue   # M8 / L4 already said so
            if oid not in on:
                out.append(find("错误", "L16 写入", where, f"动作改了 {ref}，但 `on` 里没有 {oid}", f"把 {oid} 加进 on"))
            sm = M.machine_of(oid, pn)
            p = M.props(oid).get(pn)
            if sm:
                out.append(find("错误", "L16 写入", where, f"{ref} 是状态机 {sm} 的状态字段：状态的改变写在 {sm} 的迁移里，不写进 writes",
                                f"从 writes 里去掉它；在 machine.{sm}.transitions 里写由 {aid} 触发的迁移"))
            elif isinstance(p, dict) and p.get("derived"):
                out.append(find("错误", "L16 写入", where, f"{ref} 是派生属性（{p['derived']}），由别的属性算出，不能被动作直接写",
                                "改写它所依赖的属性；或者它其实是存下来的值，就去掉 derived"))
            elif isinstance(p, dict) and p.get("immutable") and oid not in as_list(a.get("creates")):
                out.append(find("错误", "L16 写入", where, f"{ref} 创建后不可改（immutable），动作 {aid} 却改它",
                                "去掉这次写入；如果它其实可以改，就去掉 immutable"))
        for cid in as_list(a.get("emits")):
            c = M.get("contract", cid)
            if c.get("kind") and c["kind"] != "event":
                out.append(find("错误", "L13 契约", where, f"`emits` 里的 {cid} 是 {c['kind']} 契约；动作发出的应是事件（kind = event）",
                                "为发出的消息建一个 kind = event 的契约"))
        if a.get("kind") == "read" and M.mutates(aid):
            out.append(find("错误", "L16 写入", where, f"动作 {aid} 标为只读（kind = read），却改变了对象（creates / deletes / writes 或状态迁移）",
                            "去掉改动，或把 kind 改成 mutate / route / orchestrate"))
        for sub in as_list(a.get("invokes")):
            if sub == aid:
                out.append(find("错误", "L17 调用", where, f"动作 {aid} 不能在 invokes 里调用自己",
                                "从 invokes 里去掉自己"))
            elif sub in M.of["action"]:
                sm = M.get("action", sub).get("module")
                if sm and not M.can_depend(a.get("module"), sm):
                    out.append(find("错误", "L5 越界", where, f"动作 {aid} 在模块 {a.get('module')}，编排调用了模块 {sm} 的动作 {sub}，"
                                                             f"但 {a.get('module')} 不可依赖 {sm}",
                                    "把动作放进能依赖目标模块的模块里，或改边界"))
        check_triggers(M, aid, a, out)
        actors = as_list(a.get("actors"))
        for rid in as_list(a.get("requires")):
            r = M.get("rule", rid)
            if r and r.get("kind") == "invariant":
                out.append(find("错误", "L7 规则用途", where, f"`requires` 里的 {rid} 是 invariant；前置条件应是 guard 或 authz",
                                "invariant 永远为真，不是某个动作的前提；把它改成 guard，或从 requires 里拿掉"))
            if r and r.get("kind") == "authz" and actors:
                for pid in as_list(r.get("roles")):
                    if pid in M.of["role"] and pid not in actors:
                        out.append(find("错误", "L7 规则用途", where, f"前置规则 {rid} 提到角色 {pid}，但 {pid} 不能触发 {aid}",
                                        f"把 {pid} 加进 actors，或从 {rid} 的 roles 里去掉"))
        for did in as_list(a.get("calls")):
            for pm in port_modules(M, did):   # either direction: a domain port implemented by an adapter is fine
                if not M.can_depend(a.get("module"), pm) and not M.can_depend(pm, a.get("module")):
                    out.append(find("错误", "L5 越界", where, f"动作调用依赖 {did}，但它所在的模块 {a.get('module')} 与端口模块 {pm} "
                                                             "之间没有任何允许的依赖方向",
                                    f"让 {pm} 依赖 {a.get('module')}（端口接口定义在内核、适配器实现它），或反过来"))
        idem = a.get("idempotent_by")
        if isinstance(idem, str) and idem not in ("natural", "none") and idem not in params:
            out.append(find("错误", "L12 幂等键", where, f"idempotent_by = {idem!r} 不是参数，也不是 natural / none"))
        anchor_in_module(M, where, a.get("anchor"), a.get("module"), out)
        for mid, _, _ in M.transitions_by(aid):
            if a.get("anchor") and not any_match(anchor_path(a["anchor"]), M.writes_in(mid)):
                out.append(find("错误", "L6 锚点位置", where, f"动作触发 {mid} 的迁移，它的锚点 `{a['anchor']}` 却不在 {mid} 的写入区"
                                                             f"（{', '.join(M.writes_in(mid)) or '—'}）",
                                f"把入口函数放进写入区，或在 machine.{mid}.writes_in 里加上它所在的目录"))

    for mid, m in M.of["machine"].items():
        where = f"machine.{mid}"
        states = m.get("states") if isinstance(m.get("states"), dict) else {}
        oid = m.get("object")
        if len(states) < 2 and "states" in m:
            out.append(find("错误", "M3 缺必填字段", where, "状态机至少要有两个状态"))
        if oid in M.of["object"] and isinstance(m.get("field"), str):
            pt = M.prop_type(oid, m["field"])
            if pt is None:
                out.append(find("错误", "L1 状态字段", where, f"{oid} 没有属性 `{m['field']}`"))
            elif parse_type(pt)[0] != mid:
                out.append(find("错误", "L1 状态字段", where, f"{oid}.{m['field']} 的类型是 {pt}，应是 {mid}"))
        for fname in ("initial", "terminal"):
            for s in as_list(m.get(fname)):
                if states and s not in states:
                    out.append(find("错误", "L3 状态", where, f"`{fname}` 里的 {s!r} 不是这个状态机的状态"))
        for s in as_list(m.get("terminal")):
            exits = [f"→ {t.get('to')}（{t.get('by')}）" for t in as_list(m.get("transitions"))
                     if isinstance(t, dict) and s in as_list(t.get("from")) and t.get("to") != s]
            if exits:
                out.append(find("错误", "L3 状态", f"{where}.states.{s}", f"终止状态 {s!r} 还有出口：{'、'.join(exits)}",
                                f"终止状态不能再变：要么从 terminal 里去掉 {s}，要么删掉这些迁移"))
        incoming, outgoing = set(), set()
        for i, t in enumerate(as_list(m.get("transitions"))):
            if not isinstance(t, dict):
                continue
            tw = f"{where}.transitions[{i}]"
            for key in t:
                if key not in ("from", "to", "by"):
                    out.append(find("错误", "M2 未知字段", tw, f"迁移没有字段 `{key}`；只有 from、to、by"))
            for key in ("from", "to", "by"):
                if key not in t:
                    out.append(find("错误", "M3 缺必填字段", tw, f"迁移缺 `{key}`"))
            for s in as_list(t.get("from")) + as_list(t.get("to")):
                if states and s not in states:
                    out.append(find("错误", "L2 迁移", tw, f"{s!r} 不是 {mid} 的状态"))
            by = t.get("by")
            if by is not None:
                if by not in M.of["action"]:
                    out.append(find("错误", "M8 引用悬空", tw, f"`by` 应引用动作，但没有动作 `{by}`"))
                elif oid and oid not in as_list(M.get("action", by).get("on")):
                    out.append(find("错误", "L2 迁移", tw, f"动作 {by} 触发 {mid} 的迁移，但它的 `on` 里没有 {oid}"))
            outgoing.update(as_list(t.get("from")))
            if t.get("to"):
                incoming.add(t["to"])
        incoming.update(to for _, to, _, _ in M.failure_entries(mid))
        initial, terminal = set(as_list(m.get("initial"))), set(as_list(m.get("terminal")))
        if initial and oid in M.of["object"] and not any(oid in as_list(a.get("creates")) for a in M.of["action"].values()):
            out.append(find("缺口", "C13 状态不闭合", where, f"没有任何动作创建 {oid}：它的初始状态 {'、'.join(sorted(initial))} 永远到不了",
                            f"补上创建 {oid} 的动作（creates），从外部导入也是动作"))
        for s in (states if initial and as_list(m.get("transitions")) else ()):   # closure only once it has a shape
            if s not in initial and s not in incoming:
                out.append(find("缺口", "C13 状态不闭合", f"{where}.states.{s}", f"状态 {s!r} 不是初始状态，也没有任何迁移或失败能到达它",
                                "补一条迁移（或一个停在这里的失败），或删除这个状态"))
            if s not in terminal and s not in outgoing:
                out.append(find("缺口", "C13 状态不闭合", f"{where}.states.{s}", f"状态 {s!r} 没有出口，又没有标为终止状态",
                                "补一条迁移，或把它加进 terminal"))
        om = M.get("object", oid).get("module") if oid else None
        a = m.get("anchor")
        if a and om and M.module_paths(om) and not any_match(anchor_path(a), M.module_paths(om)) \
                and not any_match(anchor_path(a), M.writes_in(mid)):
            out.append(find("错误", "L6 锚点位置", where, f"锚点 `{a}` 不在对象 {oid} 所属模块 {om} 里"))

    graph = {mid: {d for d in (M.of["module"] if "*" in as_list(m.get("depends_on")) else as_list(m.get("depends_on")))
                   if d in M.of["module"] and d != mid}
             for mid, m in M.of["module"].items()}
    for cyc in cycles(graph):
        out.append(find("提示", "L14 边界循环", "module", f"模块边界允许循环依赖：{' ⇄ '.join(cyc)}",
                        "循环里的模块无法单独重生成；考虑让依赖单向"))

    fired = {aid: set() for aid in M.of["action"]}   # an action -> the actions it sets off at once (no `after`)
    into = {}                                         # "Machine.state" -> actions whose transitions enter it
    for aid in M.of["action"]:
        for m, _, to in M.transitions_by(aid):
            into.setdefault(f"{m}.{to}", set()).add(aid)
    for aid, a in M.of["action"].items():
        for t in as_list(a.get("triggers")):
            if not isinstance(t, dict) or t.get("after") is not None:
                continue
            if t.get("done") in fired and t["done"] != aid:
                fired[t["done"]].add(aid)
            for src in into.get(t.get("enters"), ()):
                if src != aid:
                    fired[src].add(aid)
    for cyc in cycles(fired):
        out.append(find("错误", "L17 触发", "action", f"自动触发成环：{' → '.join(cyc)} 互相触发，永远不会停下",
                        "去掉环上的一条触发，给它加上 after（等一段时间），或改由人发起"))

    inv_graph = {aid: {sub for sub in as_list(a.get("invokes")) if sub in M.of["action"] and sub != aid}
                 for aid, a in M.of["action"].items()}
    for cyc in cycles(inv_graph):
        out.append(find("提示", "L17 调用循环", "action", f"动作编排（invokes）成环：{' → '.join(cyc)}",
                        "确认是否有明确的终止条件；若无意递归，让编排单向"))

    for lid, ln in M.of["link"].items():
        a, b = M.get("object", ln.get("from")).get("module"), M.get("object", ln.get("to")).get("module")
        if a and b and not M.can_depend(a, b):
            out.append(find("错误", "L5 越界", f"link.{lid}", f"关系从模块 {a} 指向模块 {b}，但 {a} 不可依赖 {b}"))
        fr, to, via = ln.get("from"), ln.get("to"), ln.get("via")
        if isinstance(via, str) and fr in M.of["object"] and to in M.of["object"]:
            if fr != to and via in M.props(fr) and via in M.props(to):
                out.append(find("错误", "L15 关系", f"link.{lid}", f"`via` = {via!r} 两端都有这个属性：说不清关系由哪一端承载",
                                "把其中一端的属性改个名（如 order_id），via 写那一个"))
                continue
            if via in M.props(fr):
                side, owner, other = "from", fr, to
            elif via in M.props(to):
                side, owner, other = "to", to, fr
            else:
                out.append(find("错误", "L4 属性引用", f"link.{lid}", f"`via` = {via!r} 不是两端对象的属性"))
                continue
            check_link_via(M, f"link.{lid}", ln.get("card"), side, owner, via, other, out)

    for vid, v in M.of["value"].items():
        check_const(M, vid, v, out)
    for rid, r in M.of["rule"].items():
        if not as_list(r.get("on")) and not as_list(r.get("when")):
            out.append(find("错误", "M3 缺必填字段", f"rule.{rid}", "缺 `on`（约束什么：对象，或对象的某个属性）",
                            "状态条件规则写 when 加 present / absent，可以不写 on"))
        if any(r.get(f) is not None for f in ("when", "present", "absent")):
            check_state_condition(M, rid, r, out)
        for vid in as_list(r.get("uses")):
            if vid in M.of["value"] and "const" not in M.get("value", vid):
                out.append(find("错误", "L18 常量", f"rule.{rid}", f"`uses` 里的 {vid} 不是常量（没有 const）",
                                f"给 value.{vid} 写上 const，或从 uses 里去掉"))
        if as_list(r.get("roles")) and r.get("kind") != "authz":
            out.append(find("错误", "L7 规则用途", f"rule.{rid}", f"只有授权规则（authz）写 roles；{rid} 是 {r.get('kind')}"))
    if M.of["module"]:
        for did, d in M.of["dependency"].items():
            for p in as_list(d.get("port")):
                if not any(path_match(p, mp) or path_match(mp, p) for m in M.of["module"].values() for mp in as_list(m.get("paths"))):
                    out.append(find("错误", "L6 锚点位置", f"dependency.{did}", f"端口目录 `{p}` 不在任何模块里：边界检查管不到它",
                                    "把适配器放进某个模块的目录，或为它建一个模块"))

    for fid, f in M.of["failure"].items():
        where = f"failure.{fid}"
        if f.get("cause") == "rejected" and not f.get("rule"):
            out.append(find("错误", "L9 失败", where, "cause = rejected 时要写被违反的规则（rule）"))
        if f.get("rule") in M.of["rule"] and M.get("rule", f["rule"]).get("kind") in ("guard", "authz"):
            for aid in as_list(f.get("during")):
                if aid in M.of["action"] and f["rule"] not in as_list(M.get("action", aid).get("requires")):
                    out.append(find("错误", "L9 失败", where, f"失败说 {aid} 被 {f['rule']} 拒绝，但 {aid} 的 requires 里没有它：{aid} 根本不检查这条规则",
                                    f"把 {f['rule']} 加进 {aid} 的 requires，或改正失败的 rule"))
        if f.get("dependency"):
            for aid in as_list(f.get("during")):
                if aid in M.of["action"] and f["dependency"] not in as_list(M.get("action", aid).get("calls")):
                    out.append(find("错误", "L9 失败", where, f"失败来自依赖 {f['dependency']}，但动作 {aid} 的 `calls` 里没有它"))
        if isinstance(f.get("leaves"), str) and "." in f["leaves"]:
            mobj = M.get("machine", f["leaves"].split(".")[0]).get("object")
            if mobj and not any(mobj in as_list(M.get("action", a).get("on")) for a in as_list(f.get("during"))):
                out.append(find("错误", "L9 失败", where, f"`leaves` 的状态属于对象 {mobj}，但出错的动作不作用于它"))

    for eid, e in M.of["example"].items():
        where = f"example.{eid}"
        check_example_states(M, where, e, out)
        oc = e.get("outcome", "ok")
        if oc == "failed" and not e.get("fails"):
            out.append(find("错误", "L8 例子", where, "outcome = failed 时要写演示的失败（fails）"))
        if oc == "rejected" and not e.get("verifies"):
            out.append(find("错误", "L8 例子", where, "outcome = rejected 时要写被验证的规则（verifies）"))
        if e.get("fails") in M.of["failure"] and e.get("when") not in as_list(M.get("failure", e["fails"]).get("during")):
            out.append(find("错误", "L8 例子", where, f"演示的失败 {e['fails']} 不发生在动作 {e.get('when')} 里"))

    for sid, s in M.of["scenario"].items():
        where = f"scenario.{sid}"
        steps = as_list(s.get("steps"))
        if not steps:
            out.append(find("缺口", "C30 场景无动作", where, f"核心场景 {sid} 还没有列出经过的核心动作（steps）",
                            "补上 steps（依次经过的核心动作）；如果代码尚未实现这个场景，同时记成待决问题（decision）"))
        else:
            step_set = set(steps)
            for eid in as_list(s.get("examples")):
                if eid in M.of["example"]:
                    w = M.get("example", eid).get("when")
                    if w and w not in step_set:
                        out.append(find("错误", "L22 场景", where, f"场景 {sid} 引用了验收例子 {eid}（演练 {w}），但 {sid} 的 steps 里没有 {w}",
                                        f"把 {w} 加进 {sid} 的 steps，或从 examples 里去掉 {eid}"))
            actor = s.get("actor")
            if actor and actor in M.of["role"]:
                step_actors = [as_list(M.get("action", a).get("actors")) for a in steps if a in M.of["action"]]
                if step_actors and all(step_actors) and not any(actor in rs for rs in step_actors):
                    out.append(find("提示", "L22 场景", where, f"场景 {sid} 的主角是 {actor}，但 steps 里没有任何动作由 {actor} 触发",
                                    f"确认主角是否正确，或把 {actor} 加进对应动作的 actors"))
    if len(M.of["scenario"]) > 7:
        out.append(find("提示", "C31 场景过多", "scenario", f"核心场景有 {len(M.of['scenario'])} 条，超过 7 条会失去牵引力",
                        "只留 3–5 条最核心的用户旅程，其余细节归入验收例子（example）"))

    for cid, c in M.of["contract"].items():
        if c.get("kind") == "db":
            for x in as_list(c.get("exposes")):
                if x in M.of["object"] and M.get("object", x).get("persisted") is False:
                    out.append(find("错误", "L13 契约", f"contract.{cid}", f"db 契约暴露了没有持久化的对象 {x}"))
                elif x in M.of["action"]:
                    out.append(find("错误", "L13 契约", f"contract.{cid}", f"db 契约暴露的是表的形状（对象），不是动作 {x}",
                                    f"exposes 只写持久化的对象；{x} 对外开放就写进接口契约（http、rpc……）"))

    for cid, c in M.of["contract"].items():   # links to other systems: the map resolves them; here only what they imply
        if c.get("from") and not (c.get("kind") == "event" and c.get("direction") == "in"):
            out.append(find("错误", "L13 契约", f"contract.{cid}", "`from` 只能写在入站事件上（kind = event、direction = in）：它说这条事件由另一个系统发来",
                            "补上 kind: event 和 direction: in；不是别的系统发来的，就去掉 from"))
    for did, d in M.of["dependency"].items():
        if d.get("provided_by") and d.get("kind") != "service":
            out.append(find("错误", "L13 契约", f"dependency.{did}", f"`provided_by` 说它是仓库里的另一个系统，kind 应是 service（现在是 {d.get('kind')}）",
                            "把 kind 改成 service；它不是另一个系统，就去掉 provided_by"))

    check_data(M, out)

    # ---------------- L10/L11: decisions and dimensions
    open_q = set(M.open_decisions())
    for kind, els in M.of.items():
        for eid, b in els.items():
            for q in as_list(b.get("pending")):
                if q in M.of["decision"] and q not in open_q:
                    # the model is still coherent: a person has decided, and now has to apply it — a gap, not an error
                    out.append(find("缺口", "L10 待应用", f"{kind}.{eid}", f"{q} 已经做了决定（{M.get('decision', q).get('chosen')}），"
                                                                       "这个元素还标着待决：等人按决定改好它",
                                    f"按 {q} 的决定改好这个元素，再从 pending 里去掉 {q}"))
    for qid in sorted(open_q, key=natural_key):
        for x in as_list(M.get("decision", qid).get("affects")):
            k, b = M.el(x)
            if b is not None and qid not in as_list(b.get("pending")):
                out.append(find("错误", "L10 待决", f"decision.{qid}", f"{qid} 还没决定，却写着影响 {x}；{x} 的 pending 里没有 {qid}",
                                f"在 {k}.{x} 的 pending 里加上 {qid}：待决时以元素的 pending 为准，affects 可以不写"))
    for qid, q in M.of["decision"].items():
        opts = q.get("options") if isinstance(q.get("options"), dict) else {}
        if q.get("chosen") and opts and q["chosen"] not in opts:
            out.append(find("错误", "M5 取值越界", f"decision.{qid}", f"chosen = {q['chosen']!r} 不是选项之一（{', '.join(opts)}）"))
        if opts and len(opts) < 2:
            out.append(find("错误", "M3 缺必填字段", f"decision.{qid}", "决定至少要有两个选项"))
    for k, v in M.dims.items():
        where = f"dimensions.{k}"
        if k not in DIM_NAME:
            out.append(find("错误", "L11 维度", where, f"没有维度 {k}；只能是 K1–K13"))
            continue
        if not isinstance(v, dict) or not set(v) <= {"na", "pending"} or not v:
            out.append(find("错误", "L11 维度", where, "写成 {na: 理由} 或 {pending: [Q1]}"))
            continue
        if "na" in v and k not in NA_ALLOWED:
            out.append(find("错误", "L11 维度", where, f"{k} {DIM_NAME[k]} 不能标为不适用：每个系统都有"))
        for q in as_list(v.get("pending")):
            if q not in M.of["decision"]:
                out.append(find("错误", "M8 引用悬空", where, f"pending 引用了不存在的决定 {q}"))
            elif q not in open_q:
                out.append(find("缺口", "L10 待应用", where, f"{q} 已经做了决定（{M.get('decision', q).get('chosen')}），"
                                                         f"维度 {k} 还标着等它",
                                f"按 {q} 的决定写出承载 {k} 的元素，再去掉 dimensions.{k} 的 pending"))
    status = M.dimension_status()
    for k, (st, detail, els, has_na) in status.items():
        if st == "缺失":
            out.append(find("错误", "C1 维度被跳过", f"dimensions.{k}",
                            f"{k} {DIM_NAME[k]} 没有任何元素，也没有声明不适用或待决（载体：{DIM_CARRIERS[k]}）",
                            f"加上承载它的元素；或者声明不适用（写理由）、待决（挂上问题）：工作台里点开维度 {k} 选择，"
                            f"文件里写 dimensions.{k}: {{na: 理由}} 或 {{pending: [Q1]}}"))
        elif els and has_na:
            out.append(find("错误", "L11 维度", f"dimensions.{k}", f"{k} 声明了不适用，却有元素：{', '.join(els[:5])}"))

    # ---------------- C: closure (only a human can close these)
    dim_live = {k: st not in ("不适用", "缺失") for k, (st, *_rest) in status.items()}
    for rid, r in M.of["rule"].items():
        if not as_list(r.get("enforced_by")):
            out.append(find("缺口", "C2 规则无强制", f"rule.{rid}", f"{rid}（{r.get('def', '')}）没有任何类型、约束、断言或测试来强制",
                            "人决定由什么强制它，写进 enforced_by"))
    for kind in ("object", "machine", "action"):
        for eid, b in M.of[kind].items():
            if not b.get("anchor"):
                out.append(find("缺口", "C3 未配对", f"{kind}.{eid}", f"{KINDS[kind]['label']} {eid} 没有锚点：说不出它在代码里的哪里",
                                f"写 anchor: path::{eid}"))
    for vid, v in M.of["value"].items():
        if "const" in v and not v.get("anchor"):
            out.append(find("缺口", "C3 未配对", f"value.{vid}", f"常量 {vid} 没有锚点：说不出代码里唯一定义它的地方",
                            "写 anchor: path::CONST_NAME；其余地方只能引用它，不能再写一遍这个数"))
    for aid, a in M.of["action"].items():
        trs = [t for t in as_list(a.get("triggers")) if isinstance(t, dict)]
        if not trs:
            continue
        if any(t.get("mode", "later") == "later" for t in trs) and M.has_effect(aid) \
                and a.get("idempotent_by") in (None, "none"):
            said = a.get("idempotent_by") == "none"
            out.append(find("缺口", "C20 自动触发未幂等", f"action.{aid}", f"{aid} 由系统事后触发，可能被重放（至少一次），"
                                                                       + ("却声明了不幂等（idempotent_by = none）：重放会把效果再做一遍" if said else "却没有声明幂等"),
                            "写 idempotent_by：一个参数名，或 natural（天然幂等）" + ("；或者改成同一事务里执行（mode = same）" if said else "")))
        roles = [x for x in as_list(a.get("actors")) if x in M.of["role"]]
        if roles and not any(M.get("role", x).get("kind") == "system" for x in roles):
            out.append(find("提示", "C21 自动动作无系统角色", f"action.{aid}", f"{aid} 会被自动触发，执行者里却没有系统角色（kind = system）",
                            "补一个系统角色（如 scheduler、worker）放进 actors"))
    for aid, a in M.of["action"].items():
        if a.get("kind") in ("read", "route", "orchestrate") or as_list(a.get("invokes")):
            continue
        if not M.has_effect(aid):
            out.append(find("提示", "C19 动作没有效果", f"action.{aid}", f"{aid} 不创建、不删除、不触发迁移，没写改了哪些属性，"
                                                                    "也不调用外部依赖、不发事件、不编排其他动作",
                            "补上 creates / deletes / writes / calls / emits / invokes，或在状态机里写它触发的迁移；"
                            "如果是只读、路由或编排型核心动作，写 kind: read / route / orchestrate"))
    exercised = {e.get("when") for e in M.of["example"].values()}
    succeeded = {e.get("when") for e in M.of["example"].values() if e.get("outcome", "ok") == "ok"}
    for aid in M.of["action"]:
        if aid not in exercised:
            out.append(find("缺口", "C4 动作无例子", f"action.{aid}", f"动作 {aid} 没有任何验收例子", "补一个 example，when = 这个动作"))
        elif aid not in succeeded:
            out.append(find("缺口", "C4 动作无例子", f"action.{aid}", f"动作 {aid} 只有被拒绝或失败的例子，没有一个成功的",
                            "补一个 outcome: ok 的例子：它成功时世界变成什么样"))
    verified = {r for e in M.of["example"].values() for r in as_list(e.get("verifies"))}
    for rid, r in M.of["rule"].items():
        tested = any(is_test_path(anchor_path(x)) for x in as_list(r.get("enforced_by")))
        if rid not in verified and not tested:
            out.append(find("提示", "C5 规则无例子", f"rule.{rid}", f"{rid} 既没有例子验证，也没有测试强制"))
    for rid, r in M.of["rule"].items():
        ek = enforcement(M, r)
        if r.get("kind") != "invariant" or not as_list(r.get("enforced_by")) or ek["structural"] or ek["call"]:
            continue                                      # C2 covers "nothing"; a type, a constraint or a call covers all
        shown = {e.get("when") for e in M.of["example"].values() if rid in as_list(e.get("verifies"))}
        for aid, why in M.threats(rid).items():
            if aid not in shown:
                out.append(find("缺口", "C22 不变量未覆盖", f"rule.{rid}",
                                f"{aid} 会{'、'.join(why)}，可能让 {rid} 不成立；{rid} 只由测试或文件强制，也没有例子验证 {aid} 之后它仍成立",
                                f"补一个 when: {aid}、verifies: [{rid}] 的例子；或让 {rid} 由类型、数据库约束、"
                                f"或 {aid} 会调用的断言函数强制"))
    for aid, a in M.of["action"].items():
        for did in as_list(a.get("calls")):
            if not any(aid in as_list(f.get("during")) and f.get("dependency") == did for f in M.of["failure"].values()):
                out.append(find("缺口", "C6 调用无失败语义", f"action.{aid}", f"动作 {aid} 调用 {did}，但没写 {did} 失败时怎么办",
                                f"补一个失败：during: [{aid}]，dependency: {did}"))
    for did, d in M.of["dependency"].items():
        if not as_list(d.get("port")):
            out.append(find("缺口", "C7 依赖无端口", f"dependency.{did}", f"{did} 没有隔离端口：说不出它只许在哪里被使用",
                            "写 port: [src/adapters/...]，并写 packages"))
        if not any(did in as_list(a.get("calls")) for a in M.of["action"].values()):
            out.append(find("提示", "C17 未用", f"dependency.{did}", f"没有动作调用 {did}"))
    if dim_live["K11"] or status["K11"][0] == "缺失":
        for oid, o in M.of["object"].items():
            if o.get("persisted") is True and not o.get("lifecycle"):
                out.append(find("缺口", "C8 无生命周期", f"object.{oid}", f"{oid} 要持久化，但没写保留多久、怎么删",
                                "写 lifecycle: {retain: ..., delete: soft}，或在 dimensions 下声明 K11: {na: 理由}"))
    for cid, c in M.of["contract"].items():
        if not c.get("spec"):
            out.append(find("缺口", "C9 契约无来源", f"contract.{cid}", f"契约 {cid} 没有唯一来源文件",
                            "写 spec: api/openapi.yaml 之类；形状只存在于代码里的契约，改一次就可能打破调用方"))
    for nid, n in M.of["quality"].items():
        if not as_list(n.get("measured_by")):
            out.append(find("缺口", "C10 质量无测量", f"quality.{nid}", f"{nid}（{n.get('metric', '')} {n.get('threshold', '')}）没有测量",
                            "在 measured_by 写上测量它的东西：压测脚本、监控面板、告警规则的路径"))
    if M.of["role"]:
        for aid, a in M.of["action"].items():
            if not as_list(a.get("actors")):
                out.append(find("缺口", "C11 动作无执行者", f"action.{aid}", f"已有角色，但没写谁能触发 {aid}",
                                "在 actors 写上能执行它的角色；系统自己做的，写系统角色并在 triggers 写什么时候做"))
        for pid in M.of["role"]:
            if not any(pid in as_list(a.get("actors")) for a in M.of["action"].values()):
                out.append(find("提示", "C17 未用", f"role.{pid}", f"角色 {pid} 不能触发任何动作"))
    if status["K7"][0] in ("已定", "部分待决"):   # once consistency is being declared, every write must declare it
        for aid, a in M.of["action"].items():
            if M.has_effect(aid) and ("atomic" not in a or "idempotent_by" not in a):
                miss = "、".join(x for x in ("atomic", "idempotent_by") if x not in a)
                out.append(find("缺口", "C12 一致性未声明", f"action.{aid}", f"{aid} 会改变数据或调用外部，但没写 {miss}",
                                "atomic：要么全做要么全不做吗；idempotent_by：做两次和做一次一样吗（参数名，natural，或 none）"))
    if M.kernel.get("status") == "confirmed":
        for kind, els in M.of.items():
            if kind == "decision":   # a question can come from anyone; only the answer is the human's
                continue
            for eid, b in els.items():
                if M.source(b) in ("inferred", "default"):
                    out.append(find("缺口", "C14 未确认", f"{kind}.{eid}", f"内核已标为确认，但 {eid} 仍是{SOURCE_LABEL[M.source(b)]}",
                                    "人确认后把 source 改成 human"))
    for qid in sorted(open_q, key=natural_key):
        q = M.get("decision", qid)
        out.append(find("提示", "C15 待决", f"decision.{qid}", q.get("question", "")))
    for kind in ("rule", "dependency"):
        for eid, b in M.of[kind].items():
            if not b.get("why") and M.source(b) == "human":
                out.append(find("提示", "C16 缺理由", f"{kind}.{eid}", f"{eid} 没写理由（why）"))
    for qid, q in M.of["decision"].items():
        if q.get("chosen") and not q.get("why"):
            out.append(find("提示", "C16 缺理由", f"decision.{qid}", f"{qid} 选了 {q['chosen']}，但没写理由"))
    check_coherence(M, out)
    if not any(f["level"] == "错误" for f in out):
        try:
            size = len(render_view(M).encode("utf-8"))
        except Exception:
            size = 0
        if size > VIEW_LIMIT:
            fix = ("已经是紧凑版仍然过大：把内核按子系统拆开" if M.view_mode() == "compact"
                   else "在 kernel.yaml 的 check 里写 `view: compact`（render、保存和检查都按紧凑版）；仍然过大就把内核按子系统拆开")
            out.append(find("提示", "C29 视图过大", "KERNEL.md", f"KERNEL.md（{M.view_mode()}）有 {size // 1024} KB，超过 {VIEW_LIMIT // 1024} KB："
                            "有的工具对单个文件设了上限（如 Antigravity 的 @[KERNEL](KERNEL.md) 为 24 KB），超出的部分读不到", fix))
    n = sum(len(v) for v in M.of.values())
    if n > 80:
        out.append(find("提示", "C18 超出视界", "kernel", f"内核有 {n} 个元素，超出一个人能握住的量",
                        "按子系统拆成几份内核文件，再加一页顶层地图说明子系统之间的契约"))
    overlap = M.acceptance_overlap_modules()
    if overlap:
        out.append(find("提示", "C32 验收与肉体重叠", "kernel.acceptance",
                        f"验收目录 `{M.acceptance_dir()}` 与非内核模块（{'、'.join(overlap)}）路径重叠：守卫与检查器仅锁定其中的测试文件，不会锁死同目录业务源码",
                        "建议把验收测试放到独立目录（如 acceptance/ 或 tests/acceptance/），与业务实现物理分家"))
    return out


def cycles(graph):
    """Strongly connected components with more than one node (small graphs: plain DFS reachability)."""
    reach = {}
    for n in graph:
        seen, stack = set(), list(graph[n])
        while stack:
            x = stack.pop()
            if x not in seen:
                seen.add(x)
                stack.extend(graph.get(x, ()))
        reach[n] = seen
    out, done = [], set()
    for n in sorted(graph):
        if n in done:
            continue
        comp = sorted({n} | {m for m in reach[n] if n in reach.get(m, ())})
        done.update(comp)
        if len(comp) > 1:
            out.append(comp)
    return out


def natural_key(s):
    return [int(t) if t.isdigit() else t for t in re.split(r"(\d+)", s)]


def parse_type(expr):
    m = TYPE_EXPR.match(expr.strip()) if isinstance(expr, str) else None
    if not m or bool(m.group(1)) != bool(m.group(3)):
        return None, False, False
    return m.group(2), bool(m.group(1)), bool(m.group(4))


def check_prop(M, oid, pname, p, where, out):
    if isinstance(p, dict):
        for k in p:
            if k not in PROP_FIELDS:
                out.append(find("错误", "M2 未知字段", where, f"属性没有字段 `{k}`；可用：{', '.join(sorted(PROP_FIELDS))}"))
        if "derived" in p and (not isinstance(p["derived"], str) or not p["derived"].strip()):
            out.append(find("错误", "M4 类型不符", where, "`derived` 应是一句话：它怎么由别的属性算出来"))
        t = p.get("type")
        if t is None:
            out.append(find("错误", "M3 缺必填字段", where, "属性缺 `type`"))
            return
    else:
        t = p
    name, _, _ = parse_type(t)
    if name is None:
        if isinstance(t, list) and len(t) == 1 and isinstance(t[0], str):
            out.append(find("错误", "M9 类型表达式", where, f"列表类型没加引号，被读成了一个列表 {t!r}",
                            f"以 [ 开头的类型要加引号：写成 \"[{t[0]}]\""))
        else:
            out.append(find("错误", "M9 类型表达式", where, f"{t!r} 不是合法的类型表达式（T、T?、[T]、[T]?）"))
        return
    if name not in M.type_names():
        out.append(find("错误", "M9 类型表达式", where, f"类型 {name} 不存在：应是基础类型（{', '.join(BASE_TYPES)}）、"
                                                     "值类型、对象或状态机",
                        f"在 value 下补一个 {name}，或改用已有的类型"))
        return
    if "const" in M.get("value", name):
        out.append(find("错误", "M9 类型表达式", where, f"{name} 是常量（写了 const），不是类型",
                        f"属性的类型改用 {M.get('value', name).get('base', '基础类型')} 或别的值类型；常量由规则的 uses、自动触发的 after 引用"))
        return
    if oid and name in M.of["object"]:
        a, b = M.get("object", oid).get("module"), M.get("object", name).get("module")
        if a and b and not M.can_depend(a, b):
            out.append(find("错误", "L5 越界", where, f"{oid}（模块 {a}）的属性引用了 {name}（模块 {b}），但 {a} 不可依赖 {b}"))


def check_prop_ref(M, where, fname, ref, out, allow_object):
    obj, _, prop = ref.partition(".")
    if obj not in M.of["object"]:
        out.append(find("错误", "M8 引用悬空", where, f"`{fname}` 引用了不存在的对象 `{obj}`"))
        return
    if not prop:
        if not allow_object:
            out.append(find("错误", "M4 类型不符", where, f"`{fname}` 应写成 Object.prop"))
        return
    if prop not in M.props(obj):
        out.append(find("错误", "L4 属性引用", where, f"`{fname}` 引用了 {obj} 不存在的属性 `{prop}`"))


CARD_BY_VIA = {("from", False): ("1:1", "n:1"), ("from", True): ("1:n", "n:m"),
               ("to", False): ("1:1", "1:n"), ("to", True): ("n:1", "n:m")}


def duration_seconds(x):
    m = DURATION.match(x.strip()) if isinstance(x, str) else None
    return float(m.group(1)) * DURATION_SECONDS[m.group(2)] if m else None


def number(x):
    if isinstance(x, bool):
        return None
    if isinstance(x, (int, float)):
        return float(x)
    try:
        return float(str(x).strip())
    except ValueError:
        return None


def check_const(M, vid, v, out):
    """A constant's value fits its base, its enum values and its range."""
    if "const" not in v:
        return
    c, base, where = v["const"], v.get("base"), f"value.{vid}"
    bad = None
    if base == "enum" and c not in as_list(v.get("values")):
        bad = f"不在 values（{', '.join(map(str, as_list(v.get('values')))) or '空'}）里"
    elif base == "bool" and not isinstance(c, bool):
        bad = "应是 true 或 false"
    elif base == "int" and (isinstance(c, bool) or not isinstance(c, int)):
        bad = "应是整数"
    elif base in ("decimal", "float") and (isinstance(c, bool) or not isinstance(c, (int, float))):
        bad = "应是数"
    elif base == "duration" and duration_seconds(c) is None:
        bad = "应是时长，如 30m、2h、7d"
    if bad:
        out.append(find("错误", "L18 常量", where, f"const = {c!r} {bad}（base = {base}）"))
        return
    conv = duration_seconds if base == "duration" else number if base in ("int", "decimal", "float") else None
    rng = v.get("range")
    if conv and isinstance(rng, str) and ".." in rng and not range_problem(base, rng):
        lo, hi = (x.strip() for x in rng.split("..", 1))
        x, lo_v, hi_v = conv(c), conv(lo) if lo else None, conv(hi) if hi else None
        if x is not None and ((lo_v is not None and x < lo_v) or (hi_v is not None and x > hi_v)):
            out.append(find("错误", "L18 常量", where, f"const = {c} 超出 range {rng}"))


def cron_problem(expr):
    """None when `expr` is a valid five-field cron expression, or is not cron at all (a sentence such as 每天 02:00).
    Otherwise what is wrong with it."""
    parts = expr.split()
    if len(parts) != 5 or not all(CRON_FIELD.match(x) for x in parts):
        return None
    for (name, lo, hi), part in zip(CRON_LIMITS, parts):
        for item in part.split(","):
            rng, _, step = item.partition("/")
            if step and (not step.isdigit() or int(step) == 0):
                return f"{name}的步长 {step!r} 应是正整数"
            if rng == "*":
                continue
            ends = rng.split("-")
            if len(ends) > 2 or not all(e.isdigit() for e in ends):
                return f"{name}一段 {item!r} 写法不对"
            if not all(lo <= int(e) <= hi for e in ends):
                return f"{name}应在 {lo}–{hi} 之间（{item}）"
            if len(ends) == 2 and int(ends[0]) > int(ends[1]):
                return f"{name}的范围 {rng} 前大后小"
    return None


def date_problem(v):
    """None for a real calendar date written YYYY-MM-DD (or a date a TOML kernel already parsed)."""
    if isinstance(v, datetime.date):
        return None
    m = ISO_DATE.match(v) if isinstance(v, str) else None
    if not m:
        return "应写成 YYYY-MM-DD"
    try:
        datetime.date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
    except ValueError:
        return "不是真实存在的日期"
    return None


def range_problem(base, rng):
    """None when `range` reads as lo..hi for the value's base (either end may be left open)."""
    if not isinstance(rng, str) or ".." not in rng:
        return "应写成 下界..上界，如 0..、1..100、5m..2h（一端可以不写）"
    lo, hi = (x.strip() for x in rng.split("..", 1))
    if not lo and not hi:
        return "两端都没写，等于没有范围"
    conv = duration_seconds if base == "duration" else number if base in ("int", "decimal", "float") else None
    if conv is None:
        return None
    for end in (lo, hi):
        if end and conv(end) is None:
            return f"{end!r} 应是{'时长，如 30m' if base == 'duration' else '数'}（base = {base}）"
    if lo and hi and conv(lo) > conv(hi):
        return f"下界 {lo} 大于上界 {hi}"
    return None


def check_data(M, out):
    """Plain data mistakes the shape checks let through: names that cannot be code names, avoid lists that forbid
    real elements, enums without values, ranges and dates that do not read, modules claiming the same path, a
    source with no evidence; and, as hints, redundant entries, one term for two things, value types nobody uses."""
    for oid, o in M.of["object"].items():
        for pn in (o.get("props") if isinstance(o.get("props"), dict) else {}):
            if not CODE_NAME.match(str(pn)):
                out.append(find("错误", "M6 编号格式", f"object.{oid}", f"属性名 {pn!r} 不是代码名：只能用字母、数字、下划线，"
                                                                      "以字母或下划线开头", "改成代码里的字段名，如 paid_at"))
    for aid, a in M.of["action"].items():
        for pn in (a.get("params") if isinstance(a.get("params"), dict) else {}):
            if not CODE_NAME.match(str(pn)):
                out.append(find("错误", "M6 编号格式", f"action.{aid}", f"参数名 {pn!r} 不是代码名：只能用字母、数字、下划线，"
                                                                      "以字母或下划线开头"))
    for mid, m in M.of["machine"].items():
        for st in (m.get("states") if isinstance(m.get("states"), dict) else {}):
            if not STATE_ID.match(str(st)):
                out.append(find("错误", "M6 编号格式", f"machine.{mid}", f"状态名 {st!r} 不是代码名：只能用字母、数字、下划线、连字符，"
                                                                       "以字母或下划线开头",
                                "状态名是代码里的枚举值；人说的叫法写进状态的定义"))

    for kind, els in M.of.items():
        for eid, b in els.items():
            where = f"{kind}.{eid}"
            if kind != "glossary":
                for name in as_list(b.get("avoid")):
                    if name == eid:
                        out.append(find("错误", "L20 禁用名", where, f"`avoid` 里有它自己的编号 {eid}：代码里的类型必须叫 {eid}，"
                                                                   f"又不许叫 {eid}",
                                        f"从 avoid 里去掉 {eid}"))
                    elif name in M.kind_of and M.kind_of[name] != "glossary":
                        out.append(find("错误", "L20 禁用名", where, f"`avoid` 里的 {name} 是另一个{KINDS[M.kind_of[name]]['label']}的编号："
                                                                   f"检查器会把 {name} 的定义当成术语漂移",
                                        f"从 avoid 里去掉 {name}；如果 {name} 是旧名、本该删掉，就删掉那个元素"))

    for vid, v in M.of["value"].items():
        where = f"value.{vid}"
        vals = as_list(v.get("values"))
        if v.get("base") == "enum" and not vals:
            out.append(find("错误", "M3 缺必填字段", where, "base = enum 时要写 values（有哪些取值）"))
        elif vals and v.get("base") != "enum":
            out.append(find("错误", "M4 类型不符", where, f"写了 values，但 base = {v.get('base')}：只有 enum 才有取值列表",
                            "把 base 改成 enum，或去掉 values"))
        dup = sorted({x for x in vals if vals.count(x) > 1})
        if dup:
            out.append(find("错误", "M4 类型不符", where, f"values 里有重复：{', '.join(map(str, dup))}"))
        if v.get("range") is not None:
            bad = range_problem(v.get("base"), v["range"])
            if bad:
                out.append(find("错误", "M4 类型不符", where, f"range = {v['range']!r} {bad}"))

    dates = [("kernel", M.kernel.get("date"))] + [(f"decision.{qid}", q.get("date")) for qid, q in M.of["decision"].items()] + \
        [(f"log[{i}]", e.get("date")) for i, e in enumerate(M.log) if isinstance(e, dict)]
    for where, d in dates:
        if d is not None:
            bad = date_problem(d)
            if bad:
                out.append(find("错误", "M4 类型不符", where, f"date = {d!r} {bad}"))

    owner = {}
    for mid, m in M.of["module"].items():
        for p in as_list(m.get("paths")):
            key = (p.strip()[2:] if p.strip().startswith("./") else p.strip()).rstrip("/") or "."
            if key in owner and owner[key] != mid:
                out.append(find("错误", "L21 模块重叠", f"module.{mid}", f"`paths` 里的 {p} 也属于模块 {owner[key]}：一个目录只能属于一个模块",
                                "嵌套的目录可以（更具体的路径优先），完全相同的不行；删掉其中一处"))
            owner.setdefault(key, mid)

    # ---------------- hints
    for kind, els in M.of.items():
        for eid, b in els.items():
            if b.get("source") == "code" and not as_list(b.get("at")):
                out.append(find("提示", "C25 缺证据", f"{kind}.{eid}", "来源是代码（source: code），却没写从哪里读到的（at）",
                                "写 at: [\"path:line\"]；不是从代码读出的，就改 source"))
    for kind, els in M.of.items():
        fields = fields_of(kind)
        for eid, b in els.items():
            where = f"{kind}.{eid}"
            for fname, f in fields.items():
                if f["type"] not in ("strs", "refs", "anchors", "paths", "on", "props", "any", "exposes", "stateset") \
                        or (kind, fname) == ("value", "values"):
                    continue
                vals = as_list(b.get(fname))
                dup = [x for i, x in enumerate(vals) if x in vals[:i]]
                if dup:
                    out.append(find("提示", "C23 冗余", where, f"`{fname}` 里 {', '.join(dict.fromkeys(map(str, dup)))} 写了不止一次",
                                    "删掉重复的"))
    for mid, m in M.of["machine"].items():
        seen = set()
        for t in as_list(m.get("transitions")):
            if not isinstance(t, dict):
                continue
            for fr in as_list(t.get("from")):
                sig = (str(fr), str(t.get("to")), str(t.get("by")))
                if sig in seen:
                    out.append(find("提示", "C23 冗余", f"machine.{mid}", f"迁移 {fr} → {sig[1]}（由 {sig[2]} 触发）写了不止一次"))
                seen.add(sig)
                if fr == t.get("to"):
                    out.append(find("提示", "C23 冗余", f"machine.{mid}", f"迁移 {fr} → {fr}（由 {t.get('by')} 触发）没有改变状态",
                                    f"状态不变的动作不写迁移：它改的属性写进 writes；“只能在 {fr} 时执行”写成 guard 规则"))
    terms = {}
    for kind, els in M.of.items():
        for eid, b in els.items():
            for t in ([eid] if kind == "glossary" else []) + ([b["term"]] if isinstance(b.get("term"), str) else []):
                terms.setdefault(t.strip().casefold(), []).append(f"{kind}.{eid}")
    for t, who in terms.items():
        who = list(dict.fromkeys(who))
        if t and len(who) > 1:
            out.append(find("提示", "C24 术语冲突", who[1], f"术语“{t}”同时指 {'、'.join(who)}：人说这个词时分不清指哪个",
                            "给其中一个换个叫法；如果它们其实是同一个东西，合并成一个元素"))
    if any(isinstance(o.get("props"), dict) and o["props"] for o in M.of["object"].values()):
        used = {r["to"] for r in references(M)}
        for vid, v in M.of["value"].items():
            if "const" not in v and f"value.{vid}" not in used:
                out.append(find("提示", "C17 未用", f"value.{vid}", f"值类型 {vid} 没有被任何属性、参数或别的元素引用",
                                "让用到它的属性以它为类型；用不到就删掉"))


def check_triggers(M, aid, a, out):
    """Each automatic trigger names exactly one cause, points at real states and actions, and waits sensibly."""
    on = set(as_list(a.get("on")))
    for i, t in enumerate(as_list(a.get("triggers"))):
        if not isinstance(t, dict):
            continue
        tw = f"action.{aid}.triggers[{i}]"
        for k in t:
            if k not in TRIGGER_KEYS:
                out.append(find("错误", "M2 未知字段", tw, f"自动触发没有字段 `{k}`；可用：{', '.join(TRIGGER_KEYS)}"))
        causes = [k for k in ("enters", "done", "every") if k in t]
        if len(causes) != 1:
            out.append(find("错误", "M3 缺必填字段", tw, "自动触发要写且只写 enters（进入某状态）、done（另一个动作成功后）、"
                                                         "every（定时）中的一个"))
            continue
        k, val = causes[0], t[causes[0]]
        if not isinstance(val, str) or not val.strip():
            out.append(find("错误", "M4 类型不符", tw, f"`{k}` 应是非空字符串"))
            continue
        if k == "enters":
            check_state_ref(M, tw, "enters", val, out)
            st = M.state(val)
            if st and st[2] and st[2] not in on:
                out.append(find("错误", "L17 触发", tw, f"`enters` 的状态属于对象 {st[2]}，但动作 {aid} 不作用于它",
                                f"把 {st[2]} 加进 on"))
        elif k == "done":
            if val not in M.of["action"]:
                out.append(find("错误", "M8 引用悬空", tw, f"`done` 应引用动作，但没有动作 `{val}`"))
            elif val == aid:
                out.append(find("错误", "L17 触发", tw, f"动作 {aid} 不能由自己的完成触发"))
        after = t.get("after")
        if after is not None:
            if k == "every":
                out.append(find("错误", "L17 触发", tw, "定时触发（every）不写 after：等多久直接写在 every 里"))
            elif isinstance(after, str) and after in M.of["value"]:
                v = M.get("value", after)
                if "const" not in v:
                    out.append(find("错误", "L18 常量", tw, f"`after` 引用的 {after} 不是常量（没有 const）"))
                elif v.get("base") != "duration":
                    out.append(find("错误", "L18 常量", tw, f"`after` 引用的常量 {after} 不是时长（base = {v.get('base')}）"))
                elif (duration_seconds(v.get("const")) or 0) <= 0:
                    out.append(find("错误", "L17 触发", tw, f"`after` 引用的常量 {after} = {v.get('const')!r} 不是一段时间（要大于 0）：立即执行就不写 after"))
            elif duration_seconds(after) is None:
                out.append(find("错误", "M4 类型不符", tw, f"`after` = {after!r} 应是时长（如 30m、2h）或时长常量的编号"))
            elif duration_seconds(after) <= 0:
                out.append(find("错误", "L17 触发", tw, f"`after` = {after!r} 不是一段时间：立即执行就不写 after"))
        if k == "every" and isinstance(t.get("every"), str) and t["every"] in M.of["value"]:
            v = M.get("value", t["every"])
            if "const" not in v:
                out.append(find("错误", "L18 常量", tw, f"`every` 引用的 {t['every']} 不是常量（没有 const）"))
            elif not isinstance(v.get("const"), str) or v.get("base") not in ("string", "duration"):
                out.append(find("错误", "L18 常量", tw, f"`every` 引用的常量 {t['every']} 应是定时表达式（string）或间隔（duration）"))
            elif v.get("base") == "duration" and (duration_seconds(v["const"]) or 0) <= 0:
                out.append(find("错误", "L17 触发", tw, f"`every` 引用的常量 {t['every']} = {v['const']!r} 不是一段时间：间隔要大于 0"))
            elif v.get("base") == "string" and cron_problem(v["const"]):
                out.append(find("错误", "M4 类型不符", tw, f"常量 {t['every']} = {v['const']!r} 不是合法的定时表达式："
                                                       f"{cron_problem(v['const'])}"))
        elif k == "every" and isinstance(t.get("every"), str):
            bad = cron_problem(t["every"])
            if duration_seconds(t["every"]) is not None and duration_seconds(t["every"]) <= 0:
                out.append(find("错误", "L17 触发", tw, f"`every` = {t['every']!r} 不是一段时间：间隔要大于 0"))
            elif bad:
                out.append(find("错误", "M4 类型不符", tw, f"`every` = {t['every']!r} 不是合法的定时表达式：{bad}",
                                "五段 cron：分 时 日 月 星期，如 0 2 * * *；也可以写一句话，如 每天 02:00"))
        mode = t.get("mode")
        if mode is not None and mode not in ("same", "later"):
            out.append(find("错误", "M5 取值越界", tw, f"`mode` = {mode!r} 不在 same | later 里"))
        if mode == "same" and (k == "every" or after is not None):
            out.append(find("错误", "L17 触发", tw, "要等一段时间或定时的触发，只能事后执行（mode = later）"))


def check_example_states(M, where, e, out):
    """starts_in -> (when) -> ends_in must be something the machines allow."""
    aid = e.get("when")
    if aid not in M.of["action"]:
        return
    act = M.get("action", aid)
    created = set(as_list(act.get("creates")))
    touched = set(as_list(act.get("on"))) | created
    s, t = M.state(e.get("starts_in")), M.state(e.get("ends_in"))
    for fname, ms in (("starts_in", s), ("ends_in", t)):
        if ms and ms[2] and ms[2] not in touched:
            out.append(find("错误", "L8 例子", where, f"`{fname}` 的状态属于对象 {ms[2]}，但动作 {aid} 不作用于它"))
            return
    if s and s[2] in created:
        out.append(find("错误", "L8 例子", where, f"对象 {s[2]} 由动作 {aid} 创建，没有起点状态", "去掉 starts_in"))
        return

    def by_act(mid):
        return [(fr, to) for m, fr, to in M.transitions_by(aid) if m == mid]

    oc = e.get("outcome", "ok")
    if oc == "ok" and s and t and s[0] != t[0]:      # two machines: each end on its own
        check_example_states(M, where, {**e, "ends_in": None}, out)
        check_example_states(M, where, {**e, "starts_in": None}, out)
        return
    if oc == "ok":
        if s and t and s[0] == t[0]:
            trs = by_act(s[0])
            if trs and not any(s[1] in fr and to == t[1] for fr, to in trs):
                out.append(find("错误", "L8 例子", where, f"{s[0]} 里没有由 {aid} 触发的 {s[1]} → {t[1]} 迁移",
                                f"改正 starts_in / ends_in，或在 machine.{s[0]}.transitions 里补这条迁移"))
            elif not trs and s[1] != t[1]:
                out.append(find("错误", "L8 例子", where, f"{aid} 不触发 {s[0]} 的迁移，状态却从 {s[1]} 变成了 {t[1]}"))
        elif s:
            trs = by_act(s[0])
            if trs and not any(s[1] in fr for fr, _ in trs):
                starts = sorted({x for fr, _ in trs for x in fr})
                out.append(find("错误", "L8 例子", where, f"{aid} 在 {s[0]} 里只能从 {', '.join(starts)} 出发，不能从 {s[1]}"))
        elif t:
            if t[2] in created:
                initial = as_list(M.get("machine", t[0]).get("initial"))
                ok = set(initial) | {to for fr, to in by_act(t[0]) if set(fr) & set(initial)}   # creating, then moved on
                if initial and t[1] not in ok:
                    out.append(find("错误", "L8 例子", where, f"{aid} 创建 {t[2]}，新对象应处于初始状态（{', '.join(initial)}）"
                                                              f"或由 {aid} 从初始状态迁移到的状态，不是 {t[1]}"))
            else:
                trs = by_act(t[0])
                if trs and not any(to == t[1] for _, to in trs):
                    out.append(find("错误", "L8 例子", where, f"{aid} 在 {t[0]} 里只能到达 {', '.join(sorted({to for _, to in trs}))}，"
                                                              f"到不了 {t[1]}"))
    elif oc == "rejected":
        if s and t and s[0] == t[0] and s[1] != t[1]:
            out.append(find("错误", "L8 例子", where, f"被拒绝时什么都不该改变，状态却从 {s[1]} 变成了 {t[1]}"))
    elif oc == "failed":
        lv = M.state(M.get("failure", e.get("fails")).get("leaves")) if e.get("fails") in M.of["failure"] else None
        if lv and t and lv[0] == t[0] and lv[1] != t[1]:
            out.append(find("错误", "L8 例子", where, f"演示的失败 {e['fails']} 让对象停在 {lv[1]}，例子却结束于 {t[1]}"))
        elif not lv and e.get("fails") in M.of["failure"] and s and t and s[0] == t[0] and s[1] != t[1]:
            out.append(find("错误", "L8 例子", where, f"失败 {e['fails']} 没写停在哪个状态（leaves），对象应保持原状；"
                                                      f"例子却从 {s[1]} 变成了 {t[1]}",
                            f"让 ends_in 等于 starts_in；或者给 {e['fails']} 写 leaves"))


def check_coherence(M, out):
    """Facts that each pass on their own but contradict one another, or leave a promise nobody keeps."""
    acts, roles, objs = M.of["action"], M.of["role"], M.of["object"]
    kind_of_role = lambda r: (roles.get(r) or {}).get("kind")
    # a property typed with a machine is that machine's state field, and no other property is
    for oid in objs:
        for pn in M.props(oid):
            name, is_list, opt = parse_type(M.prop_type(oid, pn) or "")
            if name not in M.of["machine"]:
                continue
            m, where = M.get("machine", name), f"object.{oid}.props.{pn}"
            if (m.get("object"), m.get("field")) != (oid, pn):
                out.append(find("错误", "L1 状态字段", where, f"{oid}.{pn} 的类型是状态机 {name}，但 {name} 管的是 "
                                                            f"{m.get('object')}.{m.get('field')}：一套状态只能落在一个字段上",
                                f"{oid}.{pn} 改用别的类型；它要是才是状态字段，就改 {name} 的 object、field"))
            elif is_list or opt:
                out.append(find("错误", "L1 状态字段", where, f"状态字段 {oid}.{pn} 写成了 {M.prop_type(oid, pn)}：对象从创建起"
                                                            f"就处于某个状态，类型应正好是 {name}", f"改成 {name}"))
    # what happens after a failure has to be done by someone
    for fid, f in M.of["failure"].items():
        where, resp = f"failure.{fid}", f.get("response")
        if resp == "retry":
            for aid in as_list(f.get("during")):
                if aid in acts and "idempotent_by" not in acts[aid] and M.has_effect(aid):
                    out.append(find("缺口", "C20 重试未幂等", where, f"应对是重试，{aid} 却没声明幂等：重试会不会把它的效果"
                                                                  "（写数据、调用外部、发事件）再做一遍，说不清",
                                    f"给 {aid} 写 idempotent_by：一个参数名，或 natural（天然幂等）"))
                if (acts.get(aid) or {}).get("idempotent_by") == "none":
                    out.append(find("错误", "L9 失败", where, f"应对是重试，但 {aid} 声明了不幂等（idempotent_by = none）："
                                                            "重试会把它的效果再做一遍",
                                    f"给 {aid} 一个幂等键；或者应对不是重试"))
        if resp in ("compensate", "queue"):
            what = "补偿" if resp == "compensate" else "稍后处理"
            st = M.state(f.get("leaves")) if isinstance(f.get("leaves"), str) else None
            handled = st and any(
                any(isinstance(t, dict) and t.get("enters") == f["leaves"] for t in as_list(a.get("triggers")))
                or any(m == st[0] and st[1] in fr for m, fr, _ in M.transitions_by(aid)) for aid, a in acts.items())
            if not handled:
                out.append(find("缺口", "C26 失败无人接手", where,
                                f"{fid} 的应对是{what}，但说不出由哪个动作来{what}" + (
                                    f"：没有动作在进入 {f['leaves']} 时执行，也没有动作能把对象从那里带出来" if st
                                    else "：也没写失败后对象停在哪个状态（leaves）"),
                                f"写 leaves；再让{what}的动作在进入那个状态时自动执行（triggers: enters），"
                                "或者给它一条从那个状态出发的迁移"))
    # an event contract: what it exposes is the message's shape, and some action sends it
    emitted = {cid for a in acts.values() for cid in as_list(a.get("emits"))}
    for aid, a in acts.items():
        for cid in as_list(a.get("emits")):
            if M.get("contract", cid).get("direction") == "in":
                out.append(find("错误", "L13 契约", f"action.{aid}", f"{cid} 是入站事件（direction = in，别人发给我们），{aid} 不能发出它",
                                f"去掉 {aid} 的 emits 里的 {cid}；收到它时执行的动作写在 {cid} 的 exposes 里"))
    for cid, c in M.of["contract"].items():
        if c.get("kind") != "event":
            continue
        where = f"contract.{cid}"
        if c.get("direction") == "in":                # we receive it: its message shape, and the actions it sets off
            if not any(x in acts for x in as_list(c.get("exposes"))):
                out.append(find("缺口", "C27 事件无去处", where, f"入站事件 {cid} 没写收到后执行哪个动作",
                                f"在 {cid} 的 exposes 里加上处理它的动作"))
            continue
        bad = [x for x in as_list(c.get("exposes")) if x in acts]
        if bad:
            out.append(find("错误", "L13 契约", where, f"事件契约暴露的是消息的数据形状（对象），不是动作：{'、'.join(bad)}",
                            f"exposes 写消息里的对象；发出它的动作在自己的 emits 里写 {cid}；"
                            f"如果这是别人发给我们的事件，写 direction: in，exposes 里才能写收到后执行的动作"))
        if cid not in emitted:
            out.append(find("缺口", "C27 事件无来源", where, f"事件 {cid} 没有任何动作发出：订阅它的一方永远等不到",
                            f"在发出它的动作的 emits 里写上 {cid}；如果是别人发给我们的，写 direction: in"))
    # deleting: the object's lifecycle has to allow it, and a delete policy needs a delete
    deleted = {oid for a in acts.values() for oid in as_list(a.get("deletes"))}
    cascade = {}                                      # deleting X also deletes these (links with on_delete = cascade)
    for ln in M.of["link"].values():
        if ln.get("on_delete") == "cascade" and ln.get("from") in objs and ln.get("to") in objs:
            cascade.setdefault(ln["from"], set()).add(ln["to"])
    for aid, a in acts.items():
        seen, todo = {}, [(o, None) for o in as_list(a.get("deletes"))]
        while todo:
            oid, via = todo.pop()
            if oid in seen:
                continue
            seen[oid] = via
            todo += [(x, oid) for x in cascade.get(oid, ())]
        for oid, via in seen.items():
            lc = M.get("object", oid).get("lifecycle")
            if isinstance(lc, dict) and lc.get("delete") == "never":
                how = f"删除 {oid}" if via is None else f"删除 {via} 时级联删除 {oid}"
                out.append(find("错误", "L13 生命周期", f"action.{aid}", f"{aid} {how}，但 {oid} 的生命周期写着永不删除",
                                f"改 {oid} 的 lifecycle.delete（soft、archive……）" + (
                                    f"，或去掉 {aid} 的 deletes" if via is None else f"，或把关系的 on_delete 改成 restrict / nullify")))
    for lid, ln in M.of["link"].items():
        od = ln.get("on_delete")
        if od and od != "none" and ln.get("from") in objs and ln["from"] not in deleted:
            out.append(find("提示", "C17 未用", f"link.{lid}", f"写了删除 {ln['from']} 时怎样（on_delete = {od}），"
                                                              f"但没有动作删除 {ln['from']}",
                            "补上删除它的动作（定期清理也是动作），或去掉 on_delete"))
    # an example that shows a precondition rejecting the action: the action has to check it
    for eid, e in M.of["example"].items():
        aid = e.get("when")
        if aid not in acts:
            continue
        req = set(as_list(acts[aid].get("requires")))
        for rid in as_list(e.get("verifies")):
            if M.get("rule", rid).get("kind") in ("guard", "authz") and rid not in req:
                out.append(find("错误", "L8 例子", f"example.{eid}", f"例子验证前置规则 {rid}，但 {aid} 的 requires 里没有它："
                                                                    f"{aid} 根本不检查这条规则",
                                f"把 {rid} 加进 {aid} 的 requires，或换成 {aid} 真正检查的规则"))
    # an action the system runs by itself must pass its own authorization rules
    for aid, a in acts.items():
        sysr = [r for r in as_list(a.get("actors")) if kind_of_role(r) == "system"]
        auto = bool([t for t in as_list(a.get("triggers")) if isinstance(t, dict)])
        for rid in as_list(a.get("requires")) if (auto or sysr) else []:
            r = M.get("rule", rid)
            if r.get("kind") == "authz" and as_list(r.get("roles")) and not any(kind_of_role(x) == "system" for x in as_list(r.get("roles"))):
                out.append(find("错误", "L7 权限", f"action.{aid}", f"{aid} 由系统{'自动' if auto else ''}执行，但它要求的授权规则 {rid} "
                                                                  f"只允许 {'、'.join(as_list(r.get('roles')))}：系统执行时一定被拒绝",
                                f"把执行它的系统角色加进 {rid} 的 roles；或拆成人执行和系统执行两个动作"))
        for rid in as_list(a.get("requires")):
            r = M.get("rule", rid)
            if r.get("kind") != "guard":
                continue
            about = {str(x).split(".")[0] for x in as_list(r.get("on"))}
            mine = set(as_list(a.get("on"))) | set(as_list(a.get("creates")))
            if about and about <= set(objs) and not (about & mine):
                out.append(find("提示", "L7 权限", f"action.{aid}", f"{aid} 要求前置规则 {rid}，但 {rid} 约束的 "
                                                                  f"{'、'.join(sorted(about))} 不在 {aid} 的 on 里：它读不到要检查的东西",
                                f"把 {'、'.join(sorted(about))} 加进 {aid} 的 on（读到的对象也写进 on）；或换成它真正检查的规则"))
    k11 = M.dims.get("K11") if isinstance(M.dims.get("K11"), dict) else {}
    if "na" in k11:
        kept = [o for o, b in objs.items() if b.get("persisted") is True]
        if kept:
            out.append(find("提示", "C8 无生命周期", "dimensions.K11", f"K11 声明不适用（不存数据），但 {'、'.join(kept)} 写着要持久化",
                            "去掉 K11 的 na，给它们写 lifecycle；或者它们其实不持久化（persisted: false）"))
    # one action, one starting state, one result: otherwise nobody can say which happens when
    for mid in M.of["machine"]:
        targets = {}
        for fr, to, by in M.transitions(mid):
            for x in fr:
                if to is not None and to != x:
                    targets.setdefault((x, by), set()).add(to)
        for (x, by), tos in targets.items():
            if len(tos) > 1:
                out.append(find("提示", "L2 迁移", f"machine.{mid}", f"{by} 从 {x} 出发可以到 {'、'.join(sorted(tos))}："
                                                                   "分不清什么时候到哪个",
                                "拆成两个动作；或者其中一个结果其实是失败，写成 failure 的 leaves"))
    # an automatic action has to be able to run in the state its trigger leaves the object in
    def outcomes(aid):
        res = {}
        for m, _, to in M.transitions_by(aid):
            res.setdefault(m, set()).add(to)
        for oid in as_list(acts[aid].get("creates")):
            for m, mb in M.of["machine"].items():
                if mb.get("object") == oid:
                    res.setdefault(m, set()).update(as_list(mb.get("initial")))
        return res
    for bid, b in acts.items():
        starts = {}
        for m, fr, _ in M.transitions_by(bid):
            starts.setdefault(m, set()).update(fr)
        for i, t in enumerate(as_list(b.get("triggers"))):
            if not isinstance(t, dict):
                continue
            tw = f"action.{bid}.triggers[{i}]"
            if t.get("done") in acts and t["done"] != bid:
                for m, after in outcomes(t["done"]).items():
                    if m in starts and not (after & starts[m]):
                        out.append(find("错误", "L17 触发", tw, f"{t['done']} 成功后 {M.get('machine', m).get('object')} 处于 "
                                                                f"{'、'.join(sorted(map(str, after)))}，{bid} 在 {m} 里只能从 "
                                                                f"{'、'.join(sorted(starts[m]))} 出发：触发了也执行不了",
                                        f"改触发条件；或者给 {bid} 补一条从那个状态出发的迁移"))
            elif isinstance(t.get("enters"), str) and M.state(t["enters"]):
                m, st, _ = M.state(t["enters"])
                if m in starts and st not in starts[m]:
                    out.append(find("错误", "L17 触发", tw, f"进入 {t['enters']} 时执行 {bid}，但 {bid} 在 {m} 里只能从 "
                                                            f"{'、'.join(sorted(starts[m]))} 出发：触发了也执行不了",
                                    f"改成进入那些状态时触发；或者给 {bid} 补一条从 {st} 出发的迁移"))
    # who can run an action from outside has to have a way in: an interface contract exposing it
    ops = {cid: c for cid, c in M.of["contract"].items() if c.get("kind") not in ("event", "db", "file")}
    inbound = {x for c in M.of["contract"].values() if c.get("kind") == "event" and c.get("direction") == "in"
               for x in as_list(c.get("exposes"))}
    if ops or inbound:
        entry = {x for c in ops.values() for x in as_list(c.get("exposes"))} | inbound
        todo = list(entry)
        while todo:
            cur = todo.pop()
            for sub in as_list((acts.get(cur) or {}).get("invokes")):
                if sub in acts and sub not in entry:
                    entry.add(sub)
                    todo.append(sub)
        for aid, a in acts.items():
            outside = [r for r in as_list(a.get("actors")) if kind_of_role(r) in ("human", "external")]
            if outside and aid not in entry:
                out.append(find("提示", "C28 入口", f"action.{aid}", f"{'、'.join(outside)} 能触发 {aid}，但没有契约暴露它："
                                                                    "说不出从哪个入口进来",
                                f"在对应的接口契约（http、rpc、cli、lib）的 exposes 里写上 {aid}；"
                                "界面上的页面也一样，页面背后调用的接口就是契约；别人发来的事件写成 direction: in 的事件契约"))
        for cid, c in ops.items():
            for x in as_list(c.get("exposes")):
                rs = [r for r in as_list((acts.get(x) or {}).get("actors")) if r in roles]
                if rs and all(kind_of_role(r) == "system" for r in rs):
                    out.append(find("提示", "C28 入口", f"contract.{cid}", f"契约 {cid} 对外暴露了 {x}，但只有系统角色"
                                                                         f"（{'、'.join(rs)}）能触发它：外面调用了也不该成功",
                                    f"把调用它的人或外部系统加进 {x} 的 actors；或者它不该对外暴露"))
        for cid, c in M.of["contract"].items():     # an event somebody else sends: a person cannot be its sender
            if c.get("kind") == "event" and c.get("direction") == "in":
                for x in as_list(c.get("exposes")):
                    rs = [r for r in as_list((acts.get(x) or {}).get("actors")) if r in roles]
                    if rs and all(kind_of_role(r) == "human" for r in rs):
                        out.append(find("提示", "C28 入口", f"contract.{cid}", f"入站事件 {cid} 由别人发来，收到后执行 {x}，"
                                                                             f"但 {x} 只有人类角色（{'、'.join(rs)}）能触发",
                                        f"把发来事件的外部系统（kind: external）或接收它的系统角色加进 {x} 的 actors"))


def check_link_via(M, where, card, side, owner, via, other, out):
    """The property carrying a link must point at the other end, and its shape must match the cardinality."""
    name, is_list, _ = parse_type(M.prop_type(owner, via) or "")
    if name is None:
        return   # M9 already said so
    ref = f"{owner}.{via}"
    spec = M.props(owner).get(via)
    if isinstance(spec, dict) and spec.get("derived"):
        out.append(find("错误", "L15 关系", where, f"`via` = {ref} 是派生属性（读的时候算出来）：关系要由存下来的属性承载",
                        "via 写存着另一端标识的那个属性"))
        return
    if name in M.of["machine"]:
        out.append(find("错误", "L15 关系", where, f"`via` = {ref} 是状态字段，承载不了关系"))
        return
    if name in M.of["object"]:
        if name != other:
            out.append(find("错误", "L15 关系", where, f"`via` = {ref} 的类型是 {name}，不是另一端的 {other}"))
            return
    else:
        keys = as_list(M.get("object", other).get("key"))
        kt = parse_type(M.prop_type(other, keys[0]) or "")[0] if len(keys) == 1 else None
        if kt and kt != name:
            out.append(find("错误", "L15 关系", where, f"`via` = {ref} 的类型是 {name}：既不是 {other}，也不是 {other} 的键 "
                                                        f"{keys[0]} 的类型（{kt}），承载不了这条关系",
                            f"via 写成存 {other} 的那个属性（外键），或改正它的类型"))
            return
    allowed = CARD_BY_VIA[(side, is_list)]
    if card in ("1:1", "1:n", "n:1", "n:m") and card not in allowed:
        out.append(find("错误", "L15 关系", where, f"基数 {card} 与经由属性对不上：{ref} 在 {side} 一端，是"
                                                    f"{'列表' if is_list else '单个值'}，基数应是 {' 或 '.join(allowed)}",
                        "基数按 from:to 读：1:n 表示一个 from 对应多个 to"))


TEST_DIRS = {"test", "tests", "__tests__", "spec", "specs", "e2e", "acceptance",
             "integration", "testing", "testdata", "fixtures", "__mocks__", "cypress", "playwright"}
TEST_FILE = re.compile(
    r"(^test_.*\.py$|_test\.(py|go|rs|dart|rb|c|cc|cpp|cxx)$|"
    r"\.(test|spec)\.(?:[cm]?[jt]sx?|py|rb|php|cs|java|kt|kts|scala|go|rs|swift|dart)$|"
    r"Tests?\.(java|kt|kts|scala|php|cs|swift)$|_spec\.rb$|\.feature$)")


def is_test_path(path):
    """A test file by where it lives or how it is named; not by 'test' appearing somewhere (latest.ts, inspector.ts)."""
    parts = str(path).replace("\\", "/").split("/")
    return bool({x.lower() for x in parts[:-1]} & TEST_DIRS) or bool(TEST_FILE.search(parts[-1]))


def enforcement(M, r):
    """A rule's enforced_by, sorted by what it proves: structural (a type, a database constraint: nothing can
    break it), call (an assertion function every action that could break it must call), test, other (a file)."""
    types = {b.get("anchor") for k in ("object", "value", "machine") for b in M.of[k].values() if b.get("anchor")}
    types |= set(M.of["object"]) | set(M.of["value"])        # an object or value id: the type itself enforces it
    db = [anchor_path(c["spec"]) for c in M.of["contract"].values() if c.get("kind") == "db" and c.get("spec")]
    out = {"structural": [], "call": [], "test": [], "other": []}
    for a in as_list(r.get("enforced_by")):
        if not isinstance(a, str):
            continue
        path = anchor_path(a)
        if a in types or any(path_match(path, d) for d in db) or path.lower().endswith((".sql", ".prisma")):
            out["structural"].append(a)
        elif is_test_path(path):
            out["test"].append(a)
        elif "::" in a:
            out["call"].append(a)
        else:
            out["other"].append(a)
    return out


def enforcer_target(M, entry):
    """What one `enforced_by` entry points at: ("element", kind, eid, anchor_path or None) for an object or value
    id (the type itself enforces; the file is that element's anchor, then the element's raw anchor with any
    `::Symbol`, or None), else ("path", normalized path of the anchor)."""
    if isinstance(entry, str) and entry in M.kind_of and M.kind_of[entry] in ("object", "value"):
        kind = M.kind_of[entry]
        raw = M.get(kind, entry).get("anchor", "")
        return ("element", kind, entry, anchor_path(raw) or None, raw if isinstance(raw, str) and raw else None)
    return ("path", anchor_path(entry))


def enforced_refs(M, refs):
    """enforced_by entries as files for the checker: an object or value id becomes its anchor path (or goes, with
    no anchor); everything else stays as written."""
    out = []
    for a in as_list(refs):
        if isinstance(a, str) and (a in M.of["object"] or a in M.of["value"]):
            p = anchor_path(M.get(M.kind_of[a], a).get("anchor", ""))
            if p:
                out.append(p)
        else:
            out.append(a)
    return out


def condition_scope(M, rid, out=None):
    """Read a rule's state condition (when / present / absent). Returns None when it is not a usable condition,
    else (machine, object, states, present, absent, sound): `sound` are the properties the closure is checked for
    (a type that always has a value, or a missing property, needs no checking). Mistakes go to `out` when given."""
    r = M.get("rule", rid)
    out = [] if out is None else out
    where = f"rule.{rid}"
    when, present, absent = as_list(r.get("when")), as_list(r.get("present")), as_list(r.get("absent"))
    if r.get("kind") != "invariant":
        out.append(find("错误", "L19 状态条件", where, f"when / present / absent 只用于不变量；{rid} 是 {r.get('kind')}",
                        "动作执行前的状态要求，用状态机的迁移（from）表达"))
        return None
    if not when:
        out.append(find("错误", "L19 状态条件", where, "写了 present 或 absent，却没写 when（处于哪些状态时）"))
        return None
    if not present and not absent:
        out.append(find("错误", "L19 状态条件", where, "写了 when，却没写 present 或 absent（这些状态下哪些属性必须有值或为空）"))
        return None
    sts = [M.state(w) for w in when]
    if any(x is None for x in sts):
        return None                                       # M8 / L4 report the bad reference
    if len({x[0] for x in sts}) > 1:
        out.append(find("错误", "L19 状态条件", where, f"when 里的状态要属于同一台状态机：{', '.join(when)}"))
        return None
    mid, o = sts[0][0], sts[0][2]
    states = [x[1] for x in sts]
    field = M.get("machine", mid).get("field", "status")
    for ref in sorted(set(present) & set(absent)):
        out.append(find("错误", "L19 状态条件", where, f"{ref} 既在 present 里又在 absent 里"))
    sound = []
    for fname, refs in (("present", present), ("absent", absent)):
        for ref in refs:
            ob, _, pn = ref.partition(".")
            if ob != o:
                out.append(find("错误", "L19 状态条件", where, f"`{fname}` 里的 {ref} 不属于 {o}（when 的状态机 {mid} 管的对象）"))
                continue
            if pn == field:
                out.append(find("错误", "L19 状态条件", where, f"状态字段 {ref} 本身不能写进 `{fname}`"))
                continue
            spec = M.props(o).get(pn)
            if spec is None:
                continue                                  # L4 reports it
            if isinstance(spec, dict) and spec.get("derived"):
                out.append(find("错误", "L19 状态条件", where, f"{ref} 是派生属性，读的时候算出来，不能要求它有值或为空"))
                continue
            tname, _, optional = parse_type(type_str(spec) or "")
            if fname == "absent" and tname and not optional:
                out.append(find("错误", "L19 状态条件", where, f"{ref} 的类型 {type_str(spec)} 不允许为空，absent 永远不成立",
                                f"把它的类型改成 {type_str(spec)}?"))
                continue
            if fname == "present" and tname and not optional:
                continue                                  # its type already says it always has a value
            sound.append(ref)
    return mid, o, states, present, absent, sound


def condition_entries(M, rid):
    """Every way an object gets into a rule's state condition: the actions that move it in (transitions, creation)
    and the failures that leave it there. One shared computation for validate (L19) and compile_check, so the two
    cannot disagree. [{action, state, from, failure, creates, missing, check}]:
      missing  the properties nothing says anything about: not written, not set by creation, no guard on them, and
               not already guaranteed by every state the object comes from  -> L19 error
      check    the properties the action's code has to set (or clear): everything not already guaranteed
               (by a guard it checks first, or by every state it comes from); the checker looks for these in code."""
    core = condition_scope(M, rid)
    if not core:
        return []
    mid, o, states, present, absent, sound = core

    def holds(x, st):
        key = "present" if x in present else "absent"
        for rid2, r2 in M.of["rule"].items():
            sc = M.state_condition(rid2) if r2.get("kind") == "invariant" else None
            if sc and sc[0] == mid and st in sc[1] and x in as_list(r2.get(key)):
                return True
        return False

    def guarded(x, by):
        return any(M.get("rule", q).get("kind") == "guard" and x in as_list(M.get("rule", q).get("on"))
                   for q in as_list(M.get("action", by).get("requires")))

    out = []
    for fr, to, by, fid in M.entering_all(mid, states):
        if by not in M.of["action"]:
            continue
        a = M.get("action", by)
        writes = as_list(a.get("writes"))
        creates = o in as_list(a.get("creates"))
        check = [x for x in present + absent if x in sound and not guarded(x, by) and not (fr and all(holds(x, st) for st in fr))]
        missing = [x for x in check if x not in writes and not creates]
        out.append({"action": by, "state": to, "from": fr, "failure": fid, "creates": creates,
                    "missing": missing, "check": check})
    return out


def check_state_condition(M, rid, r, out):
    """when / present / absent: a closed, checkable form of 'in these states, these properties have a value'."""
    where = f"rule.{rid}"
    core = condition_scope(M, rid, out)
    if not core:
        return
    mid, o, states, present, absent, sound = core
    for ent in condition_entries(M, rid):
        by, to, fid, missing = ent["action"], ent["state"], ent["failure"], ent["missing"]
        if missing:
            need = "、".join(f"{x} {'有值' if x in present else '为空'}" for x in missing)
            frozen = [x for x in missing if isinstance(M.props(o).get(x.partition(".")[2]), dict)
                      and M.props(o)[x.partition(".")[2]].get("immutable")]
            how = f"{by} 失败（{fid}）时让 {o} 停在 {to}" if fid else f"{by} 让 {o} 进入 {to}"
            fix = (f"{'、'.join(frozen)} 创建后不可改，只能检查：给 {by} 加一条前置规则（guard，on 写 {'、'.join(frozen)}）放进 requires"
                   if frozen == missing else
                   f"在 action.{by} 的 writes 里加上 {', '.join(missing)}；或者给 {by} 加一条检查它的前置规则（guard，on 写这个属性）"
                   f"放进 requires；如果这条{'失败' if fid else '迁移'}本不该存在，删掉它")
            out.append(find("错误", "L19 状态条件", where,
                            f"{how}，{rid} 要求这时 {need}；但 {by} 既没写它（writes），也没有前置规则检查它", fix))


def check_state_ref(M, where, fname, ref, out):
    mid, _, st = ref.partition(".")
    if mid not in M.of["machine"]:
        out.append(find("错误", "M8 引用悬空", where, f"`{fname}` 应写成 Machine.state，但没有状态机 `{mid}`"))
        return
    states = M.get("machine", mid).get("states") or {}
    if not st or (isinstance(states, dict) and st not in states):
        out.append(find("错误", "L4 属性引用", where, f"`{fname}` 引用了 {mid} 不存在的状态 `{st}`"))


def anchor_in_module(M, where, anchor, mid, out):
    if not anchor or not mid or mid not in M.of["module"]:
        return
    paths = M.module_paths(mid)
    if paths and not any_match(anchor_path(anchor), paths):
        out.append(find("错误", "L6 锚点位置", where, f"锚点 `{anchor}` 不在所属模块 {mid}（{', '.join(paths)}）里",
                        "移动代码，或改正 module"))


def port_modules(M, did):
    out = set()
    for p in as_list(M.get("dependency", did).get("port")):
        for mid, m in M.of["module"].items():
            if any(path_match(p, mp) or path_match(mp, p) for mp in as_list(m.get("paths"))):
                out.add(mid)
    return out


# ================================================================ compile to the checker's config


def compile_check(M):
    """The machine-checkable projection that check_alignment.py consumes."""
    states = []
    for mid, m in M.of["machine"].items():
        st = m.get("states") if isinstance(m.get("states"), dict) else {}
        entry = {"name": mid, "owner": anchor_path(m.get("anchor", "")), "values": list(st),
                 "field": m.get("field", "status"), "raw_literals": m.get("literals", "warn"),
                 "assign_only_in": M.writes_in(mid)}
        if as_list(m.get("scope")):
            entry["applies_to"] = as_list(m.get("scope"))
        states.append(entry)
    concepts = {}
    for kind in ("object", "value", "machine"):
        for eid, b in M.of[kind].items():
            concepts[eid] = anchor_path(b.get("anchor", ""))
    anchors = []
    for kind in ("object", "value", "machine", "action", "role"):
        for eid, b in M.of[kind].items():
            if b.get("anchor"):
                anchors.append({"id": eid, "kind": "常量" if kind == "value" and "const" in b else KINDS[kind]["label"],
                                "anchor": b["anchor"]})
    for fid, f in M.of["failure"].items():
        if f.get("error"):
            anchors.append({"id": fid, "kind": "错误类型", "anchor": f["error"]})
    enforced = [{"id": rid, "rule": r.get("def", ""), "enforced_by": enforced_refs(M, r.get("enforced_by"))}
                for rid, r in M.of["rule"].items()]
    enforced += [{"id": nid, "rule": f"{n.get('metric', '')} {n.get('threshold', '')}",
                  "enforced_by": as_list(n.get("measured_by")), "label": "质量约束"}
                 for nid, n in M.of["quality"].items()]
    for cid, c in M.of["contract"].items():
        refs = ([c["spec"]] if c.get("spec") else []) + as_list(c.get("tested_by"))
        enforced.append({"id": cid, "rule": c.get("def", ""), "enforced_by": refs, "label": "契约", "silent_empty": True})
    avoid = {}
    for kind, els in M.of.items():
        for eid, b in els.items():
            for name in as_list(b.get("avoid")):
                avoid[name] = eid
    # 业务常量：代码里那一处定义的值要等于 const；用到它的元素在代码里的落点（规则的强制处、触发的执行处）不能另写数值
    constants = []
    for vid, v in M.of["value"].items():
        if "const" not in v or not v.get("anchor"):
            continue
        users, places = [], []
        for rid, r in M.of["rule"].items():
            if vid in as_list(r.get("uses")):
                users.append(f"规则 {rid}")
                places += [anchor_path(x) for x in enforced_refs(M, r.get("enforced_by"))]
        for aid, a in M.of["action"].items():
            if any(isinstance(t, dict) and vid in (t.get("after"), t.get("every")) for t in as_list(a.get("triggers"))):
                users.append(f"动作 {aid} 的触发")
                places += [anchor_path(a.get("anchor", ""))] + [anchor_path(M.get("role", r).get("anchor", ""))
                                                                for r in as_list(a.get("actors"))
                                                                if M.get("role", r).get("kind") == "system"]
        constants.append({"id": vid, "term": v.get("term", ""), "base": v.get("base", ""), "const": v["const"],
                          "anchor": v["anchor"], "used_by": users, "used_in": sorted({p for p in places if p})})
    # 自动触发：动作的入口要被执行它的系统角色（或 same 模式下触发它的动作）在代码里调用
    triggers = []
    for aid, a in M.of["action"].items():
        trs = [t for t in as_list(a.get("triggers")) if isinstance(t, dict)]
        if not trs or not a.get("anchor"):
            continue
        runners = [{"role": r, "anchor": M.get("role", r)["anchor"]} for r in as_list(a.get("actors"))
                   if M.get("role", r).get("kind") == "system" and M.get("role", r).get("anchor")]
        triggers.append({"action": aid, "anchor": a["anchor"], "runners": runners,
                         "triggers": [{"text": trigger_text(M, t), "mode": t.get("mode", "later"),
                                       "every": const_value(M, t.get("every", "")),     # the cron string or interval itself
                                       "every_name": t.get("every", ""),
                                       "done": t.get("done", ""),
                                       "done_anchor": M.get("action", t["done"]).get("anchor", "") if t.get("done") else ""}
                                      for t in trs]})
    # 不变量：可能破坏它的动作要调用强制它的断言；让对象进入状态条件的动作要给条件里的属性赋值（或清空）
    preserve = []
    for rid, r in M.of["rule"].items():
        if r.get("kind") != "invariant":
            continue
        anchor_of = lambda a: M.get("action", a).get("anchor", "")
        ek = enforcement(M, r)
        item = {"id": rid, "def": r.get("def", ""), "calls": [] if ek["structural"] else ek["call"],   # a type or constraint covers every action
                "actions": [{"action": a, "anchor": anchor_of(a), "why": why}
                            for a, why in M.threats(rid).items() if anchor_of(a)],
                "entering": [], "present": as_list(r.get("present")), "absent": as_list(r.get("absent"))}
        # the same computation as L19 (condition_entries): `missing` is what the action's code has to set or clear,
        # without what a guard it checks first, or every state it comes from, already guarantees
        item["entering"] = [{"action": e["action"], "anchor": anchor_of(e["action"]), "state": e["state"],
                             "failure": e["failure"] or "", "missing": e["check"]}
                            for e in condition_entries(M, rid) if e["check"] and anchor_of(e["action"])]
        if (item["calls"] and item["actions"]) or item["entering"]:
            preserve.append(item)
    derived = [{"object": oid, "prop": pn, "derived": p["derived"], "anchor": o.get("anchor", "")}
               for oid, o in M.of["object"].items() for pn, p in (o.get("props") if isinstance(o.get("props"), dict) else {}).items()
               if isinstance(p, dict) and p.get("derived")]
    chk = M.check
    return {
        "version": METAMODEL,
        "kernel": {"paths": M.kernel_paths(), "test_only_paths": M.acceptance_test_only_paths()},
        "modules": [{"name": mid, "paths": as_list(m.get("paths")), "may_depend_on": as_list(m.get("depends_on"))}
                    for mid, m in M.of["module"].items()],
        "states": states,
        "concepts": {"names": list(concepts), "homes": concepts},
        "invariants": enforced,
        "acceptance": {"dir": M.acceptance_dir(), "ids": sorted(M.of["example"], key=natural_key),
                       "test_only": bool(M.acceptance_overlap_modules()), "cmd": M.acceptance_cmd()},
        "anchors": anchors,
        "dependencies": [{"name": did, "packages": as_list(d.get("packages")), "port": as_list(d.get("port"))}
                         for did, d in M.of["dependency"].items() if as_list(d.get("packages"))],
        "avoid": avoid,
        "constants": constants,
        "triggers": triggers,
        "derived": derived,
        "preserve": preserve,
        "ignore": M.check_ignore(),
        "limits": chk.get("limits", {}),
        "guards": chk.get("guards", {}),
        "commands": chk.get("commands", []),
        "loop": chk.get("loop", {}),
        "check_tests": bool(chk.get("check_tests", False)),
    }


# ================================================================ rendering KERNEL.md


def md(s):
    return str(s).replace("|", "\\|").replace("\n", " ")


def code(s):
    return f"`{s}`" if s else "—"


def src_cell(M, b):
    s = M.source(b)
    at = as_list(b.get("at"))
    label = SOURCE_LABEL.get(s, s)
    if s in ("inferred", "default"):
        label += "·待确认"
    return label + (" " + ", ".join(f"`{x}`" for x in at[:2]) if at else "")


def pend(b):
    q = as_list(b.get("pending"))
    return f"（待决 {', '.join(q)}）" if q else ""


def table(headers, rows):
    if not rows:
        return ["_（无）_", ""]
    out = ["| " + " | ".join(headers) + " |", "| " + " | ".join("---" for _ in headers) + " |"]
    out += ["| " + " | ".join(md(c) if c is not None else "—" for c in r) + " |" for r in rows]
    return out + [""]


def type_str(p):
    return p.get("type") if isinstance(p, dict) else p


def dim_line(st, k):
    s, detail, _els, _na = st[k]
    if s == "不适用":
        return f"不适用：{detail}"
    if s == "待决":
        return f"待决（{', '.join(detail)}）"
    if s == "部分待决":
        return f"已定，部分待决（{', '.join(detail)}）"
    return s


def invariant_guard(M, rid):
    """For an invariant that some action could break: who could break it, and what keeps it true. Else None.
    -> {threats: [{action, why, examples}], how: text, missing: [actions with nothing keeping it]}"""
    threats = M.threats(rid)
    if not threats:
        return None
    r = M.get("rule", rid)
    ek = enforcement(M, r)
    shown = {}
    for eid, e in M.of["example"].items():
        if rid in as_list(e.get("verifies")) and e.get("when"):
            shown.setdefault(e["when"], []).append(eid)
    missing = []
    if ek["structural"]:
        how = "结构上破坏不了：" + ", ".join(f"`{x}`" for x in ek["structural"])
    elif ek["call"]:
        how = "这些动作都要调用 " + ", ".join(f"`{anchor_symbol(x)}`" for x in ek["call"]) + "（检查器核对）"
    else:
        missing = [x for x in threats if x not in shown]
        how = "例子验证" + ("；**" + ", ".join(missing) + " 没有 ← 待补**" if missing else "")
    sc = M.state_condition(rid)
    if sc and (r.get("present") or r.get("absent")):
        props = "、".join(x.split(".", 1)[-1] for x in as_list(r.get("present")) + as_list(r.get("absent")))
        how += f"；进入 {'、'.join(sc[1])} 的动作要写 {props}（验证器、检查器核对）"
    return {"threats": [{"action": a, "why": w, "examples": shown.get(a, [])} for a, w in threats.items()],
            "how": how, "missing": missing}


def condition_text(r):
    """'处于 paid 时：paid_at 有值' for a rule with a state condition, else ''."""
    when = [w.split(".", 1)[-1] for w in as_list(r.get("when")) if isinstance(w, str)]
    if not when:
        return ""
    parts = [f"{x.split('.', 1)[-1]} 有值" for x in as_list(r.get("present"))]
    parts += [f"{x.split('.', 1)[-1]} 为空" for x in as_list(r.get("absent"))]
    return f"处于 {'、'.join(when)} 时：{'，'.join(parts)}"


def const_value(M, x):
    """A constant's id -> its value as text (30m, 0 2 * * *); anything else stays as written."""
    if isinstance(x, str) and x in M.of["value"] and "const" in M.get("value", x):
        return str(M.get("value", x)["const"])
    return x


def trigger_text(M, t):
    after = t.get("after")
    if isinstance(after, str) and "const" in M.get("value", after):
        after = f"{after}（{M.get('value', after)['const']}）"
    wait = f" 满 {after}" if after and "enters" in t else f"后再等 {after}" if after else ""
    if "enters" in t:
        return f"进入 {t['enters']}{wait}"
    if "done" in t:
        return f"{t['done']} 成功{wait or '后'}"
    every = t.get("every", "")
    if isinstance(every, str) and "const" in M.get("value", every):
        every = f"{every}（{M.get('value', every)['const']}）"
    return f"定时：{every}"


CAUSE_LABEL = {"timeout": "超时", "unavailable": "不可用", "rejected": "被拒", "conflict": "冲突", "duplicate": "重复",
               "invalid": "无效", "partial": "部分成功", "crash": "崩溃"}
ROLE_ORDER = {"human": 0, "system": 1, "external": 2}


def after_text(M, after):
    if isinstance(after, str) and "const" in M.get("value", after):
        return f"{after}（{M.get('value', after)['const']}）"
    return str(after)


def flow_graph(M):
    """The business flow, computed from the model and never stored: actions sit in the lane of the role that runs
    them, object states sit in the lane of their object, and every edge comes from one place in the model
    (a transition, a creates, a trigger, a call, a failure, an emits). Each node and edge carries `sel`, the
    element that holds the fact, and `facts`, every (element, field) it was read from; edit those to change it."""
    roles, objs = M.of["role"], M.of["object"]
    nodes, edges, seen_n, seen_e = [], [], {}, {}

    def node(nid, **kw):
        if nid not in seen_n:
            seen_n[nid] = dict(id=nid, **kw)
            nodes.append(seen_n[nid])
        return seen_n[nid]

    def edge(fr, to, kind, sel, field, label=""):
        k = (fr, to, kind)
        if k in seen_e:
            e = seen_e[k]
            if (sel, field) not in [tuple(x) for x in e["facts"]]:
                e["facts"].append([sel, field])
            return e
        e = seen_e[k] = {"from": fr, "to": to, "kind": kind, "sel": sel, "facts": [[sel, field]], "label": label}
        edges.append(e)
        return e

    def lane_of(a):
        actors = [r for r in as_list(a.get("actors")) if r in roles]
        if as_list(a.get("triggers")):
            system = [r for r in actors if roles[r].get("kind") == "system"]
            if system:
                return "role." + system[0], actors
        return ("role." + actors[0] if actors else "_none"), actors

    machines_of = {}
    for mid, m in M.of["machine"].items():
        machines_of.setdefault(m.get("object"), []).append(mid)

    def state_node(mid, st):
        m = M.get("machine", mid)
        oid = m.get("object") or mid
        return node(f"state:{mid}.{st}", kind="state", sel=f"machine.{mid}", lane=f"obj:{oid}", label=st,
                    machine=mid, initial=st in as_list(m.get("initial")), terminal=st in as_list(m.get("terminal")),
                    sub=str((m.get("states") or {}).get(st) or "") if isinstance(m.get("states"), dict) else "")["id"]

    for aid, a in M.of["action"].items():
        lane, actors = lane_of(a)
        node(f"action.{aid}", kind="action", sel=f"action.{aid}", lane=lane, label=aid, term=a.get("term", ""),
             requires=as_list(a.get("requires")), also=[r for r in actors if f"role.{r}" != lane],
             auto=bool(as_list(a.get("triggers"))), action_kind=M.action_kind(aid), scenarios=M.scenarios_of(aid))
    for mid, m in M.of["machine"].items():        # every state shows, reachable or not
        for st in (m.get("states") if isinstance(m.get("states"), dict) else {}):
            state_node(mid, st)

    auto = {}   # (state node, action node) -> label, for transitions an `enters` trigger fires
    for aid, a in M.of["action"].items():
        for i, t in enumerate(as_list(a.get("triggers"))):
            if not isinstance(t, dict):
                continue
            when = "⏱ " + (f"满 {after_text(M, t['after'])}" if t.get("after") else "进入时")
            if isinstance(t.get("enters"), str) and M.state(t["enters"]):
                mid, st, _ = M.state(t["enters"])
                auto[(state_node(mid, st), f"action.{aid}")] = when
            elif t.get("done") in M.of["action"]:
                edge(f"action.{t['done']}", f"action.{aid}", "done", f"action.{aid}", "triggers",
                     "⏱ 完成后" + (f"满 {after_text(M, t['after'])}" if t.get("after") else "") +
                     ("（同一事务）" if t.get("mode") == "same" else ""))
            elif t.get("every"):
                every = str(t["every"])
                if every in M.of["value"] and "const" in M.get("value", every):
                    every += f"（{M.get('value', every)['const']}）"
                clock = node(f"clock:{aid}:{i}", kind="clock", sel=f"action.{aid}", lane=seen_n[f"action.{aid}"]["lane"],
                             label="⏱ " + every)["id"]
                edge(clock, f"action.{aid}", "every", f"action.{aid}", "triggers")

    linked_obj = set()
    for mid, m in M.of["machine"].items():
        for ti, t in enumerate(as_list(m.get("transitions"))):
            if not isinstance(t, dict) or t.get("by") not in M.of["action"]:
                continue
            act, tf = f"action.{t['by']}", f"transitions[{ti}]"
            if m.get("object") in objs:
                linked_obj.add((t["by"], m["object"]))
            for fr in as_list(t.get("from")):
                if fr in (m.get("states") or {}):
                    src = state_node(mid, fr)
                    e = edge(src, act, "from", f"machine.{mid}", tf, auto.get((src, act), ""))
                    if (src, act) in auto:
                        e["auto"] = True
                        e["facts"].append([act, "triggers"])
                        lane = seen_n[act]["lane"]
                        if seen_n[act]["also"] or (lane.startswith("role.") and roles[lane[5:]].get("kind") != "system"):
                            e["manual"] = True    # a person can take this path too: it stays a solid line
            if t.get("to") in (m.get("states") or {}):
                edge(act, state_node(mid, t["to"]), "to", f"machine.{mid}", tf)
    for (src, act), when in auto.items():      # an `enters` trigger with no matching transition still shows
        if (src, act, "from") not in seen_e:
            e = edge(src, act, "enters", act, "triggers", when)
            e["auto"] = True

    read_verb = {"read": "读", "route": "路由", "orchestrate": "编排"}
    for aid, a in M.of["action"].items():
        act, ak = f"action.{aid}", M.action_kind(aid)
        for oid in as_list(a.get("creates")):
            if oid not in objs:
                continue
            linked_obj.add((aid, oid))
            targets = [state_node(mid, st) for mid in machines_of.get(oid, [])
                       for st in as_list(M.get("machine", mid).get("initial"))]
            if not targets:
                targets = [node(f"object.{oid}", kind="object", sel=f"object.{oid}", lane=f"obj:{oid}", label=oid,
                                sub=objs[oid].get("term", ""))["id"]]
            for tg in targets:
                edge(act, tg, "creates", act, "creates", "创建")
        for oid in as_list(a.get("deletes")):
            if oid in objs:
                linked_obj.add((aid, oid))
                gone = node(f"gone:{oid}", kind="gone", sel=f"object.{oid}", lane=f"obj:{oid}", label=f"{oid} 已删除")["id"]
                edge(act, gone, "deletes", act, "deletes", "删除")
        written = {}
        for ref in as_list(a.get("writes")):
            if isinstance(ref, str) and "." in ref and ref.partition(".")[0] in objs:
                written.setdefault(ref.partition(".")[0], []).append(ref.partition(".")[2])
        for oid, pns in written.items():   # ordinary properties change on the object itself, not its states
            linked_obj.add((aid, oid))
            tg = node(f"object.{oid}", kind="object", sel=f"object.{oid}", lane=f"obj:{oid}", label=oid,
                      sub=objs[oid].get("term", ""))["id"]
            edge(act, tg, "writes", act, "writes", "改 " + "、".join(pns))
        for sub in as_list(a.get("invokes")):
            if sub in M.of["action"] and sub != aid:
                edge(act, f"action.{sub}", "invokes", act, "invokes", "路由" if ak == "route" else "编排")
        if ak in read_verb:
            for oid in as_list(a.get("on")):
                if oid in objs and (aid, oid) not in linked_obj:
                    src = node(f"object.{oid}", kind="object", sel=f"object.{oid}", lane=f"obj:{oid}", label=oid,
                               sub=objs[oid].get("term", ""))["id"]
                    edge(src, act, "reads", act, "on", read_verb[ak])
                    linked_obj.add((aid, oid))
        for did in as_list(a.get("calls")):
            if did in M.of["dependency"]:
                node(f"dependency.{did}", kind="dependency", sel=f"dependency.{did}", lane="_external", label=did,
                     sub=M.get("dependency", did).get("def", ""))
                fails = [fid for fid, f in M.of["failure"].items()
                         if aid in as_list(f.get("during")) and f.get("dependency") == did]
                edge(act, f"dependency.{did}", "calls", act, "calls", "调用" + (f"（失败见 {'、'.join(fails)}）" if fails else ""))
        for cid in as_list(a.get("emits")):
            if cid in M.of["contract"]:
                node(f"contract.{cid}", kind="contract", sel=f"contract.{cid}", lane="_external", label=cid,
                     sub=M.get("contract", cid).get("def", ""))
                edge(act, f"contract.{cid}", "emits", act, "emits", "发出")
    for fid, f in M.of["failure"].items():
        st = M.state(f["leaves"]) if isinstance(f.get("leaves"), str) else None
        for aid in as_list(f.get("during")):
            if aid not in M.of["action"]:
                continue
            starts = {f"state:{x[0]}.{fr}" for x in [st] if x for t in as_list(M.get("machine", x[0]).get("transitions"))
                      if isinstance(t, dict) and t.get("by") == aid for fr in as_list(t.get("from"))}
            if st and not (f.get("cause") == "rejected" and f"state:{st[0]}.{st[1]}" in starts):
                text = f"{fid} {CAUSE_LABEL.get(f.get('cause'), f.get('cause') or '')}".strip()
                e = edge(f"action.{aid}", state_node(st[0], st[1]), "failure", f"failure.{fid}", "leaves", text)
                if e["label"] != text and fid not in e["label"]:     # several failures end in the same state
                    e["label"] += "；" + text
            else:   # a failure that leaves no state (or a rejection that changes nothing) belongs to its action
                seen_n[f"action.{aid}"].setdefault("fails", []).append(fid)

    used = {n["lane"] for n in nodes}
    lanes = []
    for rid in sorted(roles, key=lambda r: (ROLE_ORDER.get(roles[r].get("kind"), 3), list(roles).index(r))):
        if f"role.{rid}" in used:
            lanes.append({"id": f"role.{rid}", "sel": f"role.{rid}", "label": rid, "term": roles[rid].get("term", ""),
                          "kind": roles[rid].get("kind", "")})
    if "_none" in used:
        lanes.append({"id": "_none", "sel": "", "label": "（没写谁执行）", "term": "", "kind": "none"})
    for oid in list(objs) + sorted({n["lane"][4:] for n in nodes if n["lane"].startswith("obj:")} - set(objs)):
        if f"obj:{oid}" in used:
            lanes.append({"id": f"obj:{oid}", "sel": f"object.{oid}" if oid in objs else "", "label": oid,
                          "term": (objs.get(oid) or {}).get("term", ""), "kind": "object"})
    if "_external" in used:
        lanes.append({"id": "_external", "sel": "", "label": "外部系统", "term": "", "kind": "external_sys"})
    scenarios = [{"id": sid, "title": s.get("title", ""), "def": s.get("def", ""), "actor": s.get("actor", ""),
                  "steps": [x for x in as_list(s.get("steps")) if x in M.of["action"]],
                  "outcome": s.get("outcome", ""), "examples": M.scenario_examples(sid)}
                 for sid, s in sorted(M.of["scenario"].items(), key=lambda kv: natural_key(kv[0]))]
    return {"lanes": lanes, "nodes": nodes, "edges": edges, "scenarios": scenarios}


def context_graph(M):
    """The system in its surroundings, computed from the model: who can run which action (actors), which actions
    each contract exposes or emits, which external dependencies each action calls. Edges name the field they
    come from, like the flow."""
    roles = [{"id": f"role.{rid}", "label": rid, "term": r.get("term", ""), "kind": r.get("kind", "")}
             for rid, r in sorted(M.of["role"].items(), key=lambda x: (ROLE_ORDER.get(x[1].get("kind"), 3), list(M.of["role"]).index(x[0])))]
    badges = {}
    for qid, q in M.of["quality"].items():
        for t in as_list(q.get("target")):
            k = M.kind_of.get(t)
            if k:
                badges.setdefault(f"{k}.{t}", []).append(qid)
    groups = {}
    for aid, a in M.of["action"].items():
        mid = a.get("module") if a.get("module") in M.of["module"] else "_none"
        groups.setdefault(mid, []).append({"id": f"action.{aid}", "label": aid, "term": a.get("term", ""),
                                           "auto": bool(as_list(a.get("triggers"))),
                                           "action_kind": M.action_kind(aid), "scenarios": M.scenarios_of(aid),
                                           "badges": badges.get(f"action.{aid}", [])})
    def module_badges(mid):     # qualities of the module and of the objects it owns show on the module
        out = list(badges.get(f"module.{mid}", []))
        for oid, o in M.of["object"].items():
            if o.get("module") == mid:
                out += [q for q in badges.get(f"object.{oid}", []) if q not in out]
        return out

    modules = [{"id": f"module.{mid}" if mid != "_none" else "_none", "label": mid if mid != "_none" else "（没写模块）",
                "kind": M.get("module", mid).get("kind", ""), "actions": groups[mid], "badges": module_badges(mid)}
               for mid in list(M.of["module"]) + ["_none"] if mid in groups]
    outside, edges = [], []
    for cid, c in M.of["contract"].items():
        outside.append({"id": f"contract.{cid}", "label": cid, "kind": "contract", "sub": c.get("kind", ""),
                        "def": c.get("def", ""), "objects": [x for x in as_list(c.get("exposes")) if x in M.of["object"]],
                        "badges": badges.get(f"contract.{cid}", [])})
        for x in as_list(c.get("exposes")):
            if x in M.of["action"]:
                edges.append({"from": f"action.{x}", "to": f"contract.{cid}", "kind": "exposes", "sel": f"contract.{cid}",
                              "facts": [[f"contract.{cid}", "exposes"]]})
    for did, d in M.of["dependency"].items():
        outside.append({"id": f"dependency.{did}", "label": did, "kind": "dependency", "sub": d.get("kind", ""),
                        "def": d.get("def", ""), "objects": [], "badges": badges.get(f"dependency.{did}", [])})
    for aid, a in M.of["action"].items():
        auto = bool(as_list(a.get("triggers")))
        for rid in as_list(a.get("actors")):
            if rid in M.of["role"]:
                edges.append({"from": f"role.{rid}", "to": f"action.{aid}", "kind": "actor", "sel": f"action.{aid}",
                              "facts": [[f"action.{aid}", "actors"]], "auto": auto and M.get("role", rid).get("kind") == "system"})
        for did in as_list(a.get("calls")):
            if did in M.of["dependency"]:
                edges.append({"from": f"action.{aid}", "to": f"dependency.{did}", "kind": "calls", "sel": f"action.{aid}",
                              "facts": [[f"action.{aid}", "calls"]]})
        for cid in as_list(a.get("emits")):
            if cid in M.of["contract"]:
                edges.append({"from": f"action.{aid}", "to": f"contract.{cid}", "kind": "emits", "sel": f"action.{aid}",
                              "facts": [[f"action.{aid}", "emits"]]})
    return {"roles": roles, "modules": modules, "outside": outside, "edges": edges}


ACTION_KIND_LABEL = {"read": "只读", "route": "路由", "orchestrate": "编排"}


def flow_mermaid(G):
    """The flow graph as a Mermaid flowchart: the same graph the workbench draws, for KERNEL.md."""
    ids = {n["id"]: f"n{i}" for i, n in enumerate(G["nodes"])}
    q = lambda s: '"' + str(s).replace('"', "#quot;") + '"'
    L = ["```mermaid", "flowchart LR"]
    for i, ln in enumerate(G["lanes"]):
        title = ln["label"] + (f" {ln['term']}" if ln.get("term") else "") + (" 的状态" if ln["kind"] == "object" else "")
        L.append(f"  subgraph L{i}[{q(title)}]")
        for n in G["nodes"]:
            if n["lane"] != ln["id"]:
                continue
            ak_tag = f"[{ACTION_KIND_LABEL[n['action_kind']]}] " if n["kind"] == "action" and n.get("action_kind") in ACTION_KIND_LABEL else ""
            text = n["label"] + (f" {n['term']}" if n.get("term") else "") + \
                (f"（也可 {'、'.join(n['also'])}）" if n.get("also") else "") + \
                (f"（失败 {'、'.join(n['fails'])}）" if n.get("fails") else "")
            shape = {"state": "([{}])", "dependency": "[/{}/]", "contract": "[/{}/]", "clock": "[{}]",
                     "gone": "[{}]", "object": "[{}]"}.get(n["kind"], "[{}]")
            L.append(f"    {ids[n['id']]}" + shape.format(q((("⏱ " if n.get("auto") else "") + ak_tag + text) if n["kind"] == "action" else text)))
        L.append("  end")
    for e in G["edges"]:
        a, b = ids.get(e["from"]), ids.get(e["to"])
        if not a or not b:
            continue
        if e["kind"] == "invokes":
            arrow = "==>"
        elif e["kind"] in ("failure", "done", "enters", "calls", "emits", "reads") or (e.get("auto") and not e.get("manual")):
            arrow = "-.->"
        else:
            arrow = "-->"
        L.append(f"  {a} {arrow}" + (f"|{q(e['label'])}|" if e.get("label") else "") + f" {b}")
    L.append("```")
    return L


def render(M, compact=False):
    """KERNEL.md. `compact` drops what an AI reading it for context does not need: the source column, glossary rows
    that repeat an element's own definition, the flow diagram (computed from the elements), the change log."""
    K = M.kernel
    st = M.dimension_status()
    L = []
    a = L.append

    def tbl(headers, rows, drop_last=False):
        if compact and drop_last:
            headers, rows = headers[:-1], [r[:-1] for r in rows]
        return table(headers, rows)
    n_el = sum(len(v) for v in M.of.values())
    n_open = len(M.open_decisions())
    n_unconf = sum(1 for k, els in M.of.items() if k != "decision" for b in els.values()
                   if M.source(b) in ("inferred", "default"))
    status = "已确认" if K.get("status") == "confirmed" else "草案"
    a(f"# 系统内核：{K.get('name', '')}")
    a("")
    a(f"> **由 `{M.src}` 生成（内核元模型 v{METAMODEL}），不要手改。** 改内核就改 `{M.src}`，再运行 `{RENDER_CMD}`。")
    a(f"> **状态：** {status}{' · ' + K['date'] if K.get('date') else ''} · 元素 {n_el} · 待决问题 {n_open} · 未经人确认 {n_unconf}")
    if compact:
        a("> **给 AI：** 紧凑版：每一行都是硬约束，用编号引用；肉体可自由实现，其余只能提议修改；代码要和锚点配对。")
    else:
        a("> **来源：** 人 = 用户确认 · 代码 = 从代码读出 · 推测、默认 = 待确认")
        a("> **给 AI：** 每一行都是硬约束，用编号（`Order`、`pay`、`I1`、`E1`）引用。第 6 节的肉体可以自由实现；"
          "其余只能提议修改。代码要和每个元素的锚点配对：缺了就补，错了就改，不许另起一套。")
    a("")
    a("## 0. 维度")
    a("")
    rows = [(f"{k} {DIM_NAME[k]}", dim_line(st, k)) for k, _, _ in DIMENSIONS]
    half = (len(rows) + 1) // 2
    a("| 维度 | 状态 | | 维度 | 状态 |")
    a("| --- | --- | --- | --- | --- |")
    for i in range(half):
        r2 = rows[half + i] if half + i < len(rows) else ("", "")
        a(f"| {md(rows[i][0])} | {md(rows[i][1])} | | {md(r2[0])} | {md(r2[1])} |")
    a("")
    a("## 1. 系统做什么")
    a("")
    a(K.get("purpose", "（未填）"))
    a("")
    non_goals = as_list(K.get("non_goals"))
    if non_goals:
        if compact:
            a("**刻意不做（边界）：** " + "；".join(str(x) for x in non_goals))
        else:
            a("**刻意不做（边界）：**")
            a("")
            for ng in non_goals:
                a(f"- {ng}")
        a("")
    if M.of["scenario"]:
        a("### 核心场景（用户旅程）")
        a("")
        sids = sorted(M.of["scenario"], key=natural_key)
        if compact:
            for sid in sids:
                s = M.get("scenario", sid)
                steps = " → ".join(f"`{x}`" for x in as_list(s.get("steps"))) or "（待落地）"
                who = f"（{s['actor']}）" if s.get("actor") else ""
                a(f"- **{sid} {s.get('title', '')}**{who}：{steps} ⇒ {s.get('outcome', '')}{pend(s)}")
            a("")
        else:
            rows = []
            for sid in sids:
                s = M.get("scenario", sid)
                steps = " → ".join(f"`{x}`" for x in as_list(s.get("steps"))) or "**待落地**"
                exs = M.scenario_examples(sid)
                rows.append((code(sid) + pend(s), s.get("title", ""), s.get("actor") or "—", s.get("def", ""),
                             steps, s.get("outcome", ""), ", ".join(exs) or "—"))
            L += table(["编号", "场景", "主角", "故事", "核心步骤", "结果", "例子"], rows)

    # ---------------- 名词
    a("## 2. 名词：系统是什么")
    a("")
    a("### K1 术语")
    a("")
    rows = []
    first = ("object", "action", "machine", "value", "role", "module")
    for kind in first + tuple(k for k in KINDS if k not in first and k != "glossary") + ("glossary",):
        for eid, b in M.of[kind].items():
            if kind != "glossary" and not b.get("term") and not b.get("avoid"):
                continue
            if compact and kind != "glossary" and not b.get("avoid") and not b.get("not"):
                continue                                  # its row would only repeat the element's own definition
            word = b.get("term") or eid
            means = b.get("means") if kind == "glossary" else eid
            rows.append((word, code(means) + ("" if kind == "glossary" else f" {KINDS[kind]['label']}"),
                         b.get("def", "") if not compact or kind == "glossary" else "",
                         "；".join(as_list(b.get("not"))) or "—", ", ".join(as_list(b.get("avoid"))) or "—"))
    L += table(["词", "指", "定义", "不是", "代码里不许叫"], rows)
    if M.of["value"]:
        a("### K2 值类型")
        a("")
        rows = []
        for vid, v in M.of["value"].items():
            sem = "；".join(x for x in (
                v.get("base", "") + (f"（{' / '.join(map(str, as_list(v.get('values'))))}）" if v.get("values") else ""),
                f"**常量 = {v['const']}**" if "const" in v else "",
                f"单位 {v['unit']}" if v.get("unit") else "", f"格式 {v['format']}" if v.get("format") else "",
                f"范围 {v['range']}" if v.get("range") else "", f"时区 {v['tz']}" if v.get("tz") else "") if x)
            rows.append((code(vid) + pend(v), sem, v.get("def", ""), code(v.get("anchor")), src_cell(M, v)))
        L += tbl(["值类型", "语义", "说明", "锚点", "来源"], rows, True)
    a("### K2 对象")
    a("")
    rows = []
    for oid, o in M.of["object"].items():
        props = o.get("props") if isinstance(o.get("props"), dict) else {}
        ps = []
        for pn, p in props.items():
            s = f"{pn}: {type_str(p)}"
            if pn in as_list(o.get("key")):
                s = f"**{s}**"
            if isinstance(p, dict) and p.get("def"):
                s += f"（{p['def']}）"
            if isinstance(p, dict) and p.get("derived"):
                s += f"（派生：{p['derived']}）"
            if isinstance(p, dict):
                flags = [f for f in ("unique", "immutable", "pii") if p.get(f)]
                if flags:
                    s += f" [{', '.join(flags)}]"
            ps.append(s)
        rows.append((code(oid) + pend(o), " · ".join(ps), o.get("module", ""), "是" if o.get("persisted") else "否",
                     code(o.get("anchor")), src_cell(M, o)))
    L += tbl(["对象", "属性（键加粗）", "模块", "持久化", "锚点", "来源"], rows, True)
    rels = [(code(lid) + pend(ln), f"{ln.get('from')} → {ln.get('to')}", ln.get("card", ""), ln.get("via") or "—",
             ln.get("on_delete") or "—", ln.get("def", "")) for lid, ln in M.of["link"].items()]
    for oid, o in M.of["object"].items():
        for pn, p in (o.get("props") or {}).items():
            name, is_list, _ = parse_type(type_str(p))
            if name in M.of["object"] and not M.link_via(oid, pn):
                rels.append((f"{oid}.{pn}", f"{oid} → {name}", "1:n" if is_list else "1:1", pn, "组合", "由属性隐含"))
    if rels:
        a("### K2 关系")
        a("")
        L += table(["关系", "方向", "基数", "经由", "删除时", "说明"], rels)
    a("### K3 边界")
    a("")
    layer = {"kernel": "内核", "branch": "树枝", "shared": "共享件"}
    rows = [(code(mid) + pend(m), layer.get(m.get("kind"), m.get("kind", "")), m.get("def", ""),
             ", ".join(f"`{p}`" for p in as_list(m.get("paths"))),
             ", ".join(as_list(m.get("depends_on"))) or "（不依赖任何模块）")
            for mid, m in M.of["module"].items()]
    L += table(["模块", "层", "负责", "路径", "可以依赖（白名单）"], rows)

    # ---------------- 动词
    a("## 3. 动词：系统怎么变")
    a("")
    G = flow_graph(M)
    if not compact and M.of["action"] and any(e["kind"] != "every" for e in G["edges"]):
        a("### 业务流程")
        a("")
        a("由状态机的迁移、动作的执行者、创建、删除、改属性、路由/编排调用、自动触发、外部调用和失败算出来，不单独存一份：泳道是谁执行，"
          "状态在它所属对象的泳道里；粗线是路由/编排调用，虚线是读取、自动触发、外部调用和失败。要改流程，就改这些元素。")
        a("")
        for line in flow_mermaid(G):
            a(line)
        a("")
    a("### K4 状态与迁移")
    a("")
    if not M.of["machine"]:
        a(dim_line(st, "K4"))
        a("")
    for mid, m in M.of["machine"].items():
        states = m.get("states") if isinstance(m.get("states"), dict) else {}
        a(f"**`{mid}`**（`{m.get('object')}.{m.get('field')}`）{pend(m)}：" +
          "；".join(f"{s}（{d}）" if d else s for s, d in states.items()) +
          f"。初始 {', '.join(as_list(m.get('initial')))}；终止 {', '.join(as_list(m.get('terminal'))) or '—'}。"
          f"状态只能在 {', '.join(f'`{p}`' for p in M.writes_in(mid)) or '—'} 里写入；其余迁移一律非法。"
          f"锚点 {code(m.get('anchor'))}" + ("" if compact else f" · {src_cell(M, m)}"))
        a("")
        rows = []
        for fr, to, by in M.transitions(mid):
            act = M.get("action", by)
            rows.append((" / ".join(fr) + f" → {to}", code(by), ", ".join(as_list(act.get("actors"))) or "—",
                         ", ".join(as_list(act.get("requires"))) or "—"))
        L += table(["迁移", "由动作", "谁能触发", "前置规则"], rows)
    a("### 动作")
    a("")
    rows = []
    for aid, x in M.of["action"].items():
        ak = M.action_kind(aid)
        eff = []
        if ak in ACTION_KIND_LABEL:
            eff.append(f"[{ACTION_KIND_LABEL[ak]}]")
        for mid, fr, to in M.transitions_by(aid):
            eff.append(f"{mid}: {'/'.join(fr)}→{to}")
        eff += [f"创建 {o}" for o in as_list(x.get("creates"))] + [f"删除 {o}" for o in as_list(x.get("deletes"))]
        eff += [f"改 {', '.join(as_list(x.get('writes')))}"] if x.get("writes") else []
        if x.get("invokes"):
            verb = "路由到" if ak == "route" else "编排"
            eff.append(f"{verb} {' → '.join(as_list(x.get('invokes')))}")
        eff += [f"发出 {c}" for c in as_list(x.get("emits"))]
        params = x.get("params") if isinstance(x.get("params"), dict) else {}
        sig = f"{aid}(" + ", ".join(f"{k}: {type_str(v)}" for k, v in params.items()) + ")"
        rows.append((f"`{sig}`" + pend(x), x.get("def", ""), ", ".join(as_list(x.get("on"))),
                     "；".join(eff) or "—", ", ".join(as_list(x.get("requires"))) or "—",
                     ", ".join(as_list(x.get("calls"))) or "—", x.get("module", ""), code(x.get("anchor")), src_cell(M, x)))
    L += tbl(["动作", "做什么", "作用于", "效果", "前置", "调用", "模块", "锚点", "来源"], rows, True)
    rows = []
    for aid, x in M.of["action"].items():
        for t in as_list(x.get("triggers")):
            if isinstance(t, dict):
                rows.append((code(aid), trigger_text(M, t), "定时、等待，或事后执行（最终一致）" if t.get("mode", "later") == "later"
                             else "与触发它的动作同一事务", ", ".join(as_list(x.get("actors"))) or "—"))
    if rows:
        a("### 自动触发")
        a("")
        L += table(["动作", "什么时候", "一致性", "执行者"], rows)
    a("### K5 规则")
    a("")
    kind_label = {"invariant": "不变量", "guard": "前置", "authz": "授权"}
    rows = [(rid + pend(r), kind_label.get(r.get("kind"), r.get("kind", "")), r.get("def", ""),
             "；".join(x for x in [", ".join(as_list(r.get("on"))), condition_text(r)] if x)
             + (f"；角色 {', '.join(as_list(r['roles']))}" if r.get("roles") else "")
             + (f"；常量 {', '.join(as_list(r['uses']))}" if r.get("uses") else ""),
             r.get("why") or "—", ", ".join(f"`{e}`" for e in as_list(r.get("enforced_by"))) or "**无 ← 待补**",
             src_cell(M, r)) for rid, r in sorted(M.of["rule"].items(), key=lambda kv: natural_key(kv[0]))]
    if not rows:
        a(dim_line(st, "K5"))
        a("")
    else:
        L += tbl(["编号", "类型", "规则", "约束", "为什么", "由什么强制", "来源"], rows, True)
    guard_rows = []
    for rid in sorted(M.of["rule"], key=natural_key):
        g = invariant_guard(M, rid)
        if g:
            guard_rows.append((rid, "；".join(f"{t['action']}（{'、'.join(t['why'])}"
                                              + (f"；例子 {', '.join(t['examples'])}" if t["examples"] else "") + "）"
                                              for t in g["threats"]), g["how"]))
    if guard_rows:
        a("不变量由谁守住：改了它约束的数据的动作，都可能让它不成立。")
        a("")
        L += table(["不变量", "可能破坏它的动作", "怎么守住"], guard_rows)
    a("### K6 权限与归属")
    a("")
    if M.of["role"]:
        rows = [(code(pid) + pend(p), p.get("kind", ""), p.get("def", ""),
                 ", ".join(aid for aid, x in M.of["action"].items() if pid in as_list(x.get("actors"))) or "—")
                for pid, p in M.of["role"].items()]
        L += table(["角色", "类型", "是谁", "能触发的动作"], rows)
    own = [(code(oid), o.get("owner") or "—", o.get("tenant") or "—", ", ".join(as_list(o.get("readers"))) or "—")
           for oid, o in M.of["object"].items() if o.get("owner") or o.get("tenant") or o.get("readers")]
    if own:
        L += table(["对象", "归属属性", "租户属性", "谁看得见"], own)
    if not M.of["role"] and not own:
        a(dim_line(st, "K6"))
        a("")
    a("### K7 一致性与并发")
    a("")
    rows = [(code(aid), {True: "是", False: "否"}.get(x.get("atomic"), "—"), x.get("idempotent_by") or "—",
             x.get("concurrency") or "—") for aid, x in M.of["action"].items()
            if any(k in x for k in ("atomic", "idempotent_by", "concurrency"))]
    if rows:
        L += table(["动作", "原子", "幂等键", "并发控制"], rows)
    else:
        a(dim_line(st, "K7"))
        a("")
    a("### K8 失败语义")
    a("")
    rows = [(fid + pend(f), ", ".join(as_list(f.get("during"))), f.get("cause", "") +
             (f"（{f['dependency']}）" if f.get("dependency") else "") + (f"（违反 {f['rule']}）" if f.get("rule") else ""),
             f.get("response", "") + (f"：{f['retry']}" if f.get("retry") else ""), f.get("leaves") or "—",
             f.get("user_sees", ""), code(f.get("error"))) for fid, f in sorted(M.of["failure"].items(), key=lambda kv: natural_key(kv[0]))]
    if rows:
        L += table(["编号", "动作", "原因", "系统行为", "对象停在", "用户看到", "错误类型"], rows)
    else:
        a(dim_line(st, "K8"))
        a("")

    # ---------------- 承诺
    a("## 4. 承诺：对外承诺了什么（不可逆）")
    a("")
    compat = {"frozen": "冻结", "additive": "只增不改", "versioned": "版本化", "internal": "仅内部"}
    a("### K9 对外契约")
    a("")
    rows = [(code(cid) + pend(c), c.get("kind", "") + (" · 入站（别人发来）" if c.get("direction") == "in" else ""), ", ".join(as_list(c.get("exposes"))), code(c.get("spec")),
             compat.get(c.get("compat"), c.get("compat", "")), ", ".join(as_list(c.get("consumers"))) or "—")
            for cid, c in M.of["contract"].items()]
    if rows:
        L += table(["契约", "形式", "暴露", "唯一来源", "兼容策略", "谁在依赖"], rows)
    else:
        a(dim_line(st, "K9"))
        a("")
    a("### K10 外部依赖")
    a("")
    swap = {"easy": "容易", "hard": "困难", "no": "不能"}
    rows = []
    for did, d in M.of["dependency"].items():
        fails = [fid for fid, f in M.of["failure"].items() if f.get("dependency") == did]
        rows.append((code(did) + pend(d), d.get("def", ""), "；".join(as_list(d.get("assumes"))) or "—",
                     ", ".join(f"`{p}`" for p in as_list(d.get("port"))) or "**无 ← 待补**",
                     ", ".join(as_list(d.get("packages"))) or "—", ", ".join(fails) or "—",
                     swap.get(d.get("replaceable"), "")))
    if rows:
        L += table(["依赖", "用途", "我们的假设", "端口（只许在这里用）", "包", "失效时", "可替换"], rows)
    else:
        a(dim_line(st, "K10"))
        a("")
    a("### K11 数据生命周期")
    a("")
    rows = []
    for oid, o in M.of["object"].items():
        lc = o.get("lifecycle") if isinstance(o.get("lifecycle"), dict) else None
        if o.get("persisted"):
            rows.append((code(oid), (lc or {}).get("retain", "**未写**"), (lc or {}).get("delete", "—"),
                         (lc or {}).get("migrate", "—"), (lc or {}).get("stock", "—")))
    if rows:
        L += table(["对象", "保留", "删除", "迁移", "存量体检"], rows)
    else:
        a(dim_line(st, "K11"))
        a("")
    a("### K12 质量约束")
    a("")
    rows = [(nid + pend(n), n.get("metric", ""), n.get("threshold", ""), ", ".join(as_list(n.get("target"))) or "整个系统",
             ", ".join(f"`{x}`" for x in as_list(n.get("measured_by"))) or "**无 ← 待补**")
            for nid, n in sorted(M.of["quality"].items(), key=lambda kv: natural_key(kv[0]))]
    if rows:
        L += table(["编号", "指标", "阈值", "约束谁", "怎么测"], rows)
    else:
        a(dim_line(st, "K12"))
        a("")

    # ---------------- 证据
    a("## 5. 证据：怎么知道它是对的")
    a("")
    a(f"### K13 验收例子（测试在 `{M.acceptance_dir()}`，测试名或注释里带编号）")
    a("")

    def fmt_example(eid, e, scs=()):
        tail = []
        if e.get("starts_in") and e.get("ends_in"):
            tail.append(f"{e['starts_in']} → {e['ends_in']}")
        elif e.get("starts_in"):
            tail.append(f"开始于 {e['starts_in']}")
        elif e.get("ends_in"):
            tail.append(f"结束于 {e['ends_in']}")
        if e.get("verifies"):
            tail.append(f"验证 {', '.join(as_list(e['verifies']))}")
        if e.get("fails"):
            tail.append(f"演示 {e['fails']}")
        tag = f" [{', '.join(scs)}]" if scs else ""
        return (f"- **{eid}**{tag} 给定{e.get('given', '')}，当 `{e.get('when', '')}`，则{e.get('then', '')}。"
                + (f"（{' · '.join(tail)}）" if tail else "") + pend(e))

    exs_sorted = sorted(M.of["example"].items(), key=lambda kv: natural_key(kv[0]))
    if not exs_sorted:
        a("_（无）_")
        a("")
    elif M.of["scenario"]:
        ex_scs = {}
        for sid in sorted(M.of["scenario"], key=natural_key):
            for eid in M.scenario_examples(sid):
                ex_scs.setdefault(eid, []).append(sid)
        core_exs = [(eid, e) for eid, e in exs_sorted if eid in ex_scs]
        edge_exs = [(eid, e) for eid, e in exs_sorted if eid not in ex_scs]
        if core_exs:
            a("**主场景用例**")
            a("")
            for eid, e in core_exs:
                a(fmt_example(eid, e, ex_scs[eid]))
            a("")
        if edge_exs:
            a("**边缘与异常用例**")
            a("")
            for eid, e in edge_exs:
                a(fmt_example(eid, e))
            a("")
    else:
        for eid, e in exs_sorted:
            a(fmt_example(eid, e))
        a("")

    # ---------------- 肉体、差异、决定
    a("## 6. 肉体（可以整块重新生成）")
    a("")
    branches = [m for m in M.of["module"] if M.get("module", m).get("kind") == "branch"]
    shared = [m for m in M.of["module"] if M.get("module", m).get("kind") == "shared"]
    a("只要满足以上各节，下面这些模块的内部实现由 AI 决定；验收看行为，不审实现：" +
      ("、".join(f"`{m}`（{', '.join(as_list(M.get('module', m).get('paths')))}）" for m in branches) or "（无）") + "。")
    if shared:
        a("")
        a("共享件，可以重写，但影响面大，改接口要先提议：" + "、".join(f"`{m}`" for m in shared) + "。")
    a("")
    a("## 7. 与“平均项目”不同的决定")
    a("")
    rows = [(qid, q.get("question", ""),
             f"{q['chosen']}：{(q.get('options') or {}).get(q['chosen'], '')}" if q.get("chosen") else "待决",
             q.get("deviates", ""))
            for qid, q in sorted(M.of["decision"].items(), key=lambda kv: natural_key(kv[0])) if q.get("deviates")]
    L += table(["编号", "决定", "本项目", "平均项目的做法"], rows)
    a("## 8. 决定")
    a("")
    a("### 待决问题")
    a("")
    rows = []
    for qid in sorted(M.open_decisions(), key=natural_key):
        q = M.get("decision", qid)
        affected = M.affected(qid)
        opts = q.get("options") if isinstance(q.get("options"), dict) else {}
        rows.append((qid, q.get("question", ""), " · ".join(f"{k} {v}" for k, v in opts.items()), ", ".join(affected) or "—"))
    L += table(["编号", "问题", "选项与后果", "影响"], rows)
    done = [(qid, q.get("question", ""), f"{q.get('chosen')}：{(q.get('options') or {}).get(q.get('chosen'), '')}",
             q.get("why") or "—", ", ".join(M.affected(qid)) or "—", q.get("date") or "—")
            for qid, q in sorted(M.of["decision"].items(), key=lambda kv: natural_key(kv[0])) if q.get("chosen")]
    if done:
        a("### 已做的决定")
        a("")
        L += tbl(["编号", "问题", "选择", "理由", "影响", "日期"], done, True)
    if not compact:
        a("## 9. 变更记录")
        a("")
        rows = [(e.get("date", ""), e.get("change", ""), e.get("why", ""), ", ".join(as_list(e.get("affected"))))
                for e in M.log if isinstance(e, dict)]
        L += table(["日期", "改了什么", "为什么", "受影响"], rows)
    return "\n".join(L).rstrip() + "\n"


def render_view(M):
    """THE text of KERNEL.md: render() in the mode `check.view` says. Written by render --write and the studio,
    compared by the checker. Rendered once per Model."""
    mode = M.view_mode()
    if mode not in M._view_cache:
        M._view_cache[mode] = render(M, compact=(mode == "compact"))
    return M._view_cache[mode]


# ================================================================ the metamodel, printed


def describe_field(f):
    t = f["type"]
    if t in ("ref", "refs"):
        tos = f["to"]
        names = "任意元素" if tos == "*" else " / ".join("\"*\"" if x == "*" else x for x in tos)
        return ("→ " if t == "ref" else "→ [") + names + ("" if t == "ref" else "]")
    if t == "enum":
        return " \\| ".join(f["choices"]) if len(f["choices"]) <= 6 else "见下文"
    return {"str": "文本", "strs": "[文本]", "bool": "true/false", "prop": "Object.prop", "state": "Machine.state",
            "stateset": "[Machine.state]", "on": "[Object 或 Object.prop]", "props": "[Object.prop]", "key": "属性名 或 [属性名]", "any": "[任意元素]", "anchor": "path::Symbol", "anchors": "[path::Symbol]",
            "paths": "[路径]", "typed": "{名字 = 类型}", "states": "{状态 = 定义}", "options": "{选项 = 后果}",
            "transitions": "[{from, to, by → action}]", "lifecycle": "{retain, delete, migrate, stock}",
            "exposes": "→ [action / object]", "triggers": "[{enters / done / every, after, mode}]",
            "scalar": "值", "xref": "系统.契约"}.get(t, t)


def metamodel_markdown():
    L = [f"# 内核元模型 v{METAMODEL}（由 `kernel_model.py schema` 生成）", "",
         "每个元素都有公共外壳：" + "、".join(f"`{k}`" for k in ENVELOPE) + "。下表列出 `kernel` 头部信息、`def` 在各种类里写什么、"
         "外壳里必填的字段，以及各种类自己的字段；**粗体**为必填。", "",
         "### `kernel` 头部信息", "",
         "| 字段 | 取值 | 说明 |", "| --- | --- | --- |"]
    for fname, f in HEADER.items():
        name = f"**{fname}**" if f["req"] else fname
        L.append(f"| {name} | {describe_field(f)} | {md(f['desc'])} |")
    L.append("")
    for kind, spec in KINDS.items():
        L.append(f"### `{kind}` {spec['label']}（{spec['group']}；{'、'.join(spec['dims']) or '—'}；编号 `{spec['id']}`）")
        L.append("")
        L.append(spec["doc"] + f" 配对：{spec['pair']}。")
        L.append("")
        L.append("| 字段 | 取值 | 说明 |")
        L.append("| --- | --- | --- |")
        fields = fields_of(kind)
        for fname in [r for r in ENVELOPE if r in spec["required"] or r == "def"]:
            name = f"**{fname}**" if fname in spec["required"] else fname
            L.append(f"| {name} | {describe_field(fields[fname])} | {md(fields[fname]['desc'])} |")
        for fname, f in spec["fields"].items():
            name = f"**{fname}**" if fname in spec["required"] else fname
            desc = f["desc"]
            if f["type"] == "enum" and len(f["choices"]) > 6:
                desc = (desc + "：" if desc else "") + " · ".join(f["choices"])
            L.append(f"| {name} | {describe_field(f)} | {md(desc)} |")
        L.append("")
    L.append("### `systems` 系统地图（只写在多系统仓库的根 kernel.yaml 里；不是元素种类）")
    L.append("")
    L.append("地图只能有 `kernel`、`systems`、`decision`、`log`、`check`，不放元素；每个系统自己的完整内核在它的 `path` 目录里。"
             "系统编号匹配 `[a-z][a-z0-9_-]*`。`affects` 可以写系统编号。")
    L.append("")
    L.append("| 字段 | 取值 | 说明 |")
    L.append("| --- | --- | --- |")
    for fname, f in SYSTEM_FIELDS.items():
        name = f"**{fname}**" if f["req"] else fname
        L.append(f"| {name} | {describe_field(f)} | {md(f['desc'])} |")
    L.append("")
    L.append("### `check` 检查器设置（不属于模型）")
    L.append("")
    L.append("| 字段 | 取值 | 说明 |")
    L.append("| --- | --- | --- |")
    for fname, f in CHECK_FIELDS.items():
        L.append(f"| {fname} | {describe_field(f)} | {md(f['desc'])} |")
    L.append("")
    return "\n".join(L)


def json_schema():
    def fs(f):
        t = f["type"]
        if t == "bool":
            return {"type": "boolean"}
        if t == "enum":
            return {"enum": list(f["choices"])}
        if t in ("strs", "refs", "anchors", "paths", "on", "props", "any", "exposes", "key", "stateset"):
            return {"anyOf": [{"type": "string"}, {"type": "array", "items": {"type": "string"}}]}
        if t == "typed":
            prop = {"type": "object", "properties": {k: {"type": "boolean"} if k in ("unique", "immutable", "pii")
                                                     else {"type": "string"} for k in PROP_FIELDS},
                    "required": ["type"], "additionalProperties": False}
            return {"type": "object", "additionalProperties": {"anyOf": [{"type": "string"}, prop]}}
        if t in ("states", "options"):
            return {"type": "object", "additionalProperties": {"type": "string"}}
        if t == "transitions":
            return {"type": "array", "items": {"type": "object", "required": ["from", "to", "by"], "additionalProperties": False,
                                               "properties": {"from": {"anyOf": [{"type": "string"},
                                                                                 {"type": "array", "items": {"type": "string"}}]},
                                                              "to": {"type": "string"}, "by": {"type": "string"}}}}
        if t == "triggers":
            return {"type": "array", "items": {"type": "object", "additionalProperties": False,
                                               "properties": {"enters": {"type": "string"}, "done": {"type": "string"},
                                                              "every": {"type": "string"}, "after": {"type": "string"},
                                                              "mode": {"enum": ["same", "later"]}}}}
        if t == "scalar":
            return {"type": ["string", "number", "boolean"]}
        if t == "lifecycle":
            return {"type": "object", "additionalProperties": False,
                    "properties": {k: ({"enum": list(v)} if isinstance(v, tuple) else {"type": "string"})
                                   for k, v in LIFECYCLE_FIELDS.items()}}
        return {"type": "string"}

    props = {"metamodel": {"const": METAMODEL},
             "kernel": {"type": "object", "additionalProperties": False,
                        "required": [k for k, f in HEADER.items() if f["req"]],
                        "properties": {k: dict(fs(f), description=f["desc"]) for k, f in HEADER.items()}},
             "dimensions": {"type": "object", "additionalProperties": False,
                            "properties": {k: {"type": "object", "additionalProperties": False,
                                               "properties": {"na": {"type": "string"},
                                                              "pending": {"type": "array", "items": {"type": "string"}}}}
                                           for k, _, _ in DIMENSIONS}},
             "systems": {"type": "object", "description": "系统地图：多系统仓库根 kernel.yaml 的 systems（地图不放元素）",
                         "propertyNames": {"pattern": "^[a-z][a-z0-9_-]*$"},
                         "additionalProperties": {"type": "object", "additionalProperties": False,
                                                  "required": [k for k, f in SYSTEM_FIELDS.items() if f["req"]],
                                                  "properties": {k: dict(fs(f), description=f["desc"]) for k, f in SYSTEM_FIELDS.items()}}},
             "log": {"type": "array", "items": {"type": "object"}},
             "check": {"type": "object", "properties": {
                 **{k: dict(fs(f), description=f["desc"]) for k, f in CHECK_FIELDS.items()},
                 "ignore": {"anyOf": [{"type": "string", "minLength": 1}, {"type": "array", "items": {"type": "string", "minLength": 1}}]},
                 "commands": {"type": "array", "items": {"type": "object", "required": ["run"], "properties": {
                     "name": {"type": "string", "minLength": 1}, "run": {"type": "string", "minLength": 1},
                     "when": {"enum": list(COMMAND_STAGES)}, "timeout": {"type": "number", "exclusiveMinimum": 0}}}},
                 "acceptance_cmd": {"anyOf": [
                     {"type": "string", "minLength": 1},
                     {"type": "object", "required": ["run"], "properties": {
                         "name": {"type": "string", "minLength": 1}, "run": {"type": "string", "minLength": 1},
                         "when": {"enum": list(COMMAND_STAGES)}, "timeout": {"type": "number", "exclusiveMinimum": 0}}}]},
                 "loop": {"type": "object", "properties": {
                     "max_rounds": {"type": "integer", "minimum": 0}, "base": {"type": "string", "minLength": 1},
                     "scope": {"enum": ["all", "changed"]},
                     "run_commands": {"anyOf": [{"type": "boolean"}, {"enum": list(LOOP_RUN_COMMANDS)}]}}},
                 "limits": {"type": "object", "properties": {
                     "max_file_lines": {"type": "integer", "minimum": 1},
                     "exclude": {"anyOf": [{"type": "string", "minLength": 1}, {"type": "array", "items": {"type": "string", "minLength": 1}}]},
                     "max_acceptance_mocks": {"anyOf": [{"type": "integer", "minimum": 0}, {"const": False}]}}},
                 "guards": {"type": "object", "properties": {
                     "forbid": {"type": "array", "items": {"type": "string", "minLength": 1}},
                     "custom": {"type": "array", "items": {"type": "object", "required": ["name", "pattern"], "properties": {
                         "name": {"type": "string", "minLength": 1}, "pattern": {"type": "string", "minLength": 1}}}}}},
                 "check_tests": {"type": "boolean"}}}}
    for kind, spec in KINDS.items():
        fields = fields_of(kind)
        props[kind] = {"type": "object", "description": spec["label"] + "：" + spec["doc"],
                       "propertyNames": {"pattern": "^" + spec["id"] + "$"},
                       "additionalProperties": {"type": "object", "additionalProperties": False, "required": spec["required"],
                                                "properties": {k: dict(fs(f), description=f["desc"]) for k, f in fields.items()}}}
    return {"$schema": "http://json-schema.org/draft-07/schema#", "title": f"kernel-map kernel.yaml / kernel.toml (metamodel {METAMODEL})",
            "type": "object", "required": ["metamodel", "kernel"], "additionalProperties": False, "properties": props}


# ================================================================ draft from an inventory

KERNEL_DIRS = {"domain", "core", "kernel", "model", "models", "entity", "entities", "schema", "schemas", "types"}
STATE_NAME = re.compile(r"(status|state|phase|stage|step|lifecycle)$", re.I)
TYPE_KINDS = {"class", "interface", "type", "struct", "record", "model", "dataclass", "message", "table"}


def toml_str(s):
    return json.dumps(s, ensure_ascii=False)


def toml_key(k):
    return k if re.fullmatch(r"[A-Za-z0-9_-]+", k) else toml_str(k)


def toml_val(v):
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, float)):
        return str(v)
    if isinstance(v, list):
        return "[" + ", ".join(toml_val(x) for x in v) + "]"
    if isinstance(v, dict):
        return "{ " + ", ".join(f"{toml_key(k)} = {toml_val(x)}" for k, x in v.items()) + " }"
    return toml_str(v)


def to_toml(doc, comments=None):
    """Minimal TOML writer for kernel documents: scalars, lists, one level of element tables, sub-tables."""
    comments = comments or {}
    L = []
    for k, v in doc.items():
        if not isinstance(v, dict):
            L.append(f"{toml_key(k)} = {toml_val(v)}")
    for k, v in doc.items():
        if not isinstance(v, dict):
            continue
        if k in comments:
            L += ["", comments[k]]
        if k in KINDS:
            for eid, body in v.items():
                L += ["", f"[{k}.{toml_key(eid)}]"]
                subs = []
                for fk, fv in body.items():
                    if isinstance(fv, dict) and fk in ("props", "params", "states", "options"):
                        subs.append((fk, fv))
                    else:
                        L.append(f"{toml_key(fk)} = {toml_val(fv)}")
                for fk, fv in subs:
                    L.append(f"[{k}.{toml_key(eid)}.{fk}]")
                    L += [f"{toml_key(a)} = {toml_val(b)}" for a, b in fv.items()]
        else:
            L += ["", f"[{toml_key(k)}]"]
            L += [f"{toml_key(a)} = {toml_val(b)}" for a, b in v.items()]
    return "\n".join(L).strip() + "\n"


# ================================================================ canonical form, YAML, writing

FILE_ORDER = ["scenario", "module", "glossary", "value", "object", "link", "machine", "action", "rule", "role", "failure",
              "contract", "dependency", "quality", "example", "decision"]
FIRST_FIELDS = ["title", "term", "def", "not", "avoid"]
LAST_FIELDS = ["why", "source", "at", "pending"]
GROUP_TITLE = {"场景": "场景：为什么存在、核心用户旅程", "名词": "名词：系统是什么", "动词": "动词：系统怎么变",
               "承诺": "承诺：对外承诺了什么（不可逆）", "证据": "证据：怎么知道它是对的", "治理": "治理：谁决定、还缺什么"}
YAML_HEAD = ("系统内核：按内核元模型 v{v} 填写的数据（字段含义见技能的 references/metamodel.md）。\n"
             "这是内核的唯一来源，只能由人修改。KERNEL.md 由它生成：{render}\n"
             "可视化查看和编辑：python3 .kernel-map/bin/kernel_studio.py（保存时按规范格式重写本文件，注释不保留；理由写进 why）\n"
             "yaml-language-server: $schema=./.kernel-map/kernel.schema.json")


def _ordered(d, first, last=()):
    if not isinstance(d, dict):
        return d
    out = {k: d[k] for k in first if k in d}
    out.update({k: v for k, v in d.items() if k not in out and k not in last})
    out.update({k: d[k] for k in last if k in d})
    return out


def canonical(data):
    """The same data with keys in metamodel order (unknown keys kept, at the end): stable diffs."""
    if not isinstance(data, dict):
        return data
    out = {}
    for k in ["metamodel", "kernel", "systems", "dimensions"] + FILE_ORDER + ["log", "check"]:
        if k in data:
            out[k] = data[k]
    out.update({k: v for k, v in data.items() if k not in out})
    if isinstance(out.get("systems"), dict):
        out["systems"] = {sid: _ordered(b, list(SYSTEM_FIELDS)) for sid, b in out["systems"].items()}
    if isinstance(out.get("kernel"), dict):
        out["kernel"] = _ordered(out["kernel"], list(HEADER))
    if isinstance(out.get("dimensions"), dict):
        out["dimensions"] = {k: _ordered(v, ["na", "pending"]) for k, v in
                             sorted(out["dimensions"].items(), key=lambda kv: natural_key(str(kv[0])))}
    for kind in KINDS:
        table = out.get(kind)
        if not isinstance(table, dict):
            continue
        order = FIRST_FIELDS + [f for f in KINDS[kind]["fields"]]
        new = {}
        for eid, body in table.items():
            if not isinstance(body, dict):
                new[eid] = body
                continue
            b = _ordered(body, order, LAST_FIELDS)
            for f in ("props", "params"):
                if isinstance(b.get(f), dict):
                    b[f] = {pn: _ordered(pv, ["type", "def", "unique", "immutable", "pii", "derived"]) for pn, pv in b[f].items()}
            if isinstance(b.get("lifecycle"), dict):
                b["lifecycle"] = _ordered(b["lifecycle"], list(LIFECYCLE_FIELDS))
            if isinstance(b.get("transitions"), list):
                b["transitions"] = [_ordered(t, ["from", "to", "by"]) for t in b["transitions"]]
            if isinstance(b.get("triggers"), list):
                b["triggers"] = [_ordered(t, list(TRIGGER_KEYS)) for t in b["triggers"]]
            new[eid] = b
        out[kind] = new
    if isinstance(out.get("log"), list):
        out["log"] = [_ordered(e, ["date", "change", "why", "affected"]) for e in out["log"]]
    return out


def _yaml_flow(p):
    n = len(p)
    if n == 2 and p[0] in ("dimensions", "systems"):
        return True
    if n == 4 and p[0] in KINDS and p[2] in ("props", "params"):
        return True
    if n == 3 and p[0] in KINDS and p[2] == "lifecycle":
        return True
    if n == 4 and p[0] == "machine" and p[2] == "transitions":
        return True
    if n == 4 and p[0] == "action" and p[2] == "triggers":
        return True
    return p[0] == "check" and n >= 3


def to_yaml(data, head=None):
    """Canonical kernel.yaml text: metamodel order, one blank line between elements, a comment per kind."""
    doc = canonical(data)
    comments, group = {}, None
    for kind in FILE_ORDER:
        if kind in doc:
            spec = KINDS[kind]
            c = []
            if spec["group"] != group:
                group = spec["group"]
                c.append(f"═══════════ {GROUP_TITLE[group]} ═══════════")
            dims = "、".join(spec["dims"])
            c.append(f"{spec['label']}" + (f"（{dims}）" if dims else "") + f"：{spec['doc']}")
            comments[(kind,)] = "\n".join(c)
    if "systems" in doc:
        comments[("systems",)] = ("系统：每个系统自己的内核在 path 目录里（kernel.yaml），路径都相对那个目录。\n"
                                  "def 管什么 · path 目录 · owner 负责 · exports 别的系统可以直接 import 的路径")
    if "log" in doc:
        comments[("log",)] = "变更记录：改内核时追加一条"
    if "check" in doc:
        comments[("check",)] = "═══════════ 检查器设置（不属于模型）═══════════"
    if head is None:
        head = (MAP_HEAD if is_map(doc) else YAML_HEAD).format(v=METAMODEL, render=RENDER_CMD)
    return kernel_yaml.dump(doc, flow=_yaml_flow, comments=comments, header=head,
                            gap=lambda p: len(p) == 2 and p[0] in KINDS,
                            plain=lambda p: len(p) == 3 and p[0] in KINDS)   # metamodel field names such as `on`


def dump_spec(data, name):
    """Serialize kernel data for the file `name` (kernel.yaml / kernel.toml)."""
    if spec_format(name) == "yaml":
        return to_yaml(data)
    return to_toml(canonical(data))


def layout_lines(text):
    """(line number, text) for the lines that carry data: comment lines dropped, trailing comments and spaces
    trimmed. Two files with the same layout lines differ only in comments."""
    return [(no, kernel_yaml._strip_comment(x)) for no, x in enumerate(text.splitlines(), 1)
            if not x.strip().startswith("#")]


def layout_diff(current, canonical_text):
    """None when `current` is laid out canonically (comments aside); else (line number, current, canonical)."""
    a, b = layout_lines(current), layout_lines(canonical_text)
    for i in range(max(len(a), len(b))):
        x = a[i] if i < len(a) else None
        y = b[i] if i < len(b) else None
        if x is None or y is None or x[1] != y[1]:
            no = x[0] if x else (a[-1][0] + 1 if a else 1)
            return no, x[1] if x else None, y[1] if y else None
    return None


def write_spec(path, data):
    """Write kernel data atomically, in the format the file name says. Returns the new hash."""
    text = dump_spec(data, path)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, path)
    return file_hash(path)


# ================================================================ references, renames (for tools)


def references(M):
    """Every typed reference between elements: [{from: 'kind.id', field, to: 'kind.id'}]."""
    out = []

    def add(src, field, rid):
        k = M.kind_of.get(rid) if isinstance(rid, str) else None
        if k:
            out.append({"from": src, "field": field, "to": f"{k}.{rid}"})

    for kind, els in M.of.items():
        fields = fields_of(kind)
        for eid, b in els.items():
            src = f"{kind}.{eid}"
            for fname, f in fields.items():
                v = b.get(fname)
                if v is None:
                    continue
                t = f["type"]
                if t in ("ref", "refs", "any", "exposes"):
                    for r in as_list(v):
                        add(src, fname, r)
                elif t in ("on", "props", "prop", "state", "stateset"):
                    for r in as_list(v):
                        if isinstance(r, str):
                            add(src, fname, r.split(".", 1)[0])
                elif t == "typed" and isinstance(v, dict):
                    for pn, p in v.items():
                        te = p.get("type") if isinstance(p, dict) else p
                        add(src, f"{fname}.{pn}", parse_type(te)[0] if isinstance(te, str) else None)
                elif t == "anchors" and fname == "enforced_by":      # an object or value id: the type itself enforces
                    for r in as_list(v):
                        if isinstance(r, str) and M.kind_of.get(r) in ("object", "value"):
                            add(src, fname, r)
                elif t == "transitions":
                    for tr in as_list(v):
                        if isinstance(tr, dict):
                            add(src, "transitions", tr.get("by"))
                elif t == "triggers":
                    for tr in as_list(v):
                        if isinstance(tr, dict):
                            add(src, "triggers", tr["enters"].split(".", 1)[0] if isinstance(tr.get("enters"), str) else None)
                            add(src, "triggers", tr.get("done"))
                            add(src, "triggers", tr.get("after"))
                            add(src, "triggers", tr.get("every"))
    return out


def _sub_type(expr, old, new):
    name, is_list, opt = parse_type(expr) if isinstance(expr, str) else (None, False, False)
    if name != old:
        return expr
    return ("[" + new + "]" if is_list else new) + ("?" if opt else "")


def _sub_dotted(v, old, new):
    if isinstance(v, str) and (v == old or v.startswith(old + ".")):
        return new + v[len(old):]
    return v


def _map_affected(entry, fn):
    """Rewrite each name in a log entry's `affected` (a list, or a single string)."""
    if not isinstance(entry, dict):
        return
    v = entry.get("affected")
    if isinstance(v, list):
        entry["affected"] = [fn(x) if isinstance(x, str) else x for x in v]
    elif isinstance(v, str):
        entry["affected"] = fn(v)


def _rekey(d, old, new):
    return {(new if k == old else k): v for k, v in d.items()}


def rename(data, kind, old, new):
    """Rename element `kind.old` to `new` and rewrite every reference to it. Returns new data."""
    data = copy.deepcopy(data)
    table = data.get(kind)
    if not isinstance(table, dict) or old not in table:
        raise ModelError(f"没有 {kind}.{old}")
    if not re.fullmatch(KINDS[kind]["id"], new or ""):
        raise ModelError(f"{KINDS[kind]['label']}的编号应匹配 `{KINDS[kind]['id']}`")
    if new == old:
        return data
    if any(isinstance(data.get(k), dict) and new in data[k] for k in KINDS) or new in BASE_TYPES:
        raise ModelError(f"`{new}` 已经被占用：编号全局唯一")
    data[kind] = _rekey(table, old, new)
    for k in KINDS:
        fields = fields_of(k)
        for body in (data.get(k) or {}).values():
            if not isinstance(body, dict):
                continue
            for fname, f in fields.items():
                if fname not in body:
                    continue
                v, t = body[fname], f["type"]
                if t in ("ref", "refs", "any", "exposes"):
                    body[fname] = [new if x == old else x for x in v] if isinstance(v, list) else (new if v == old else v)
                elif t in ("on", "props", "prop", "state", "stateset"):
                    body[fname] = [_sub_dotted(x, old, new) for x in v] if isinstance(v, list) else _sub_dotted(v, old, new)
                elif t == "anchors" and fname == "enforced_by" and k == "rule" and kind in ("object", "value"):
                    body[fname] = [new if x == old else x for x in v] if isinstance(v, list) else (new if v == old else v)
                elif t == "typed" and isinstance(v, dict):
                    for pn, p in v.items():
                        if isinstance(p, dict):
                            p["type"] = _sub_type(p.get("type"), old, new)
                        else:
                            v[pn] = _sub_type(p, old, new)
                elif t == "transitions" and isinstance(v, list):
                    for tr in v:
                        if isinstance(tr, dict) and tr.get("by") == old:
                            tr["by"] = new
                elif t == "triggers" and isinstance(v, list):
                    for tr in v:
                        if isinstance(tr, dict):
                            for tk in ("done", "after", "every"):
                                if tr.get(tk) == old:
                                    tr[tk] = new
                            if "enters" in tr:
                                tr["enters"] = _sub_dotted(tr["enters"], old, new)
    for dv in (data.get("dimensions") or {}).values():
        if isinstance(dv, dict) and isinstance(dv.get("pending"), list):
            dv["pending"] = [new if q == old else q for q in dv["pending"]]
    for entry in data.get("log") or []:      # `Order` and its members (`Order.paid_at`) alike
        _map_affected(entry, lambda x: _sub_dotted(x, old, new))
    return data


MEMBERS = {("object", "prop"): "props", ("action", "param"): "params", ("machine", "state"): "states",
           ("decision", "option"): "options"}


def rename_member(data, kind, eid, member, old, new):
    """Rename a property, parameter, state or option inside one element, with its references."""
    data = copy.deepcopy(data)
    field = MEMBERS.get((kind, member))
    body = (data.get(kind) or {}).get(eid)
    if not field or not isinstance(body, dict) or not isinstance(body.get(field), dict) or old not in body[field]:
        raise ModelError(f"{kind}.{eid} 没有 {old}")
    if not isinstance(new, str) or not new.strip() or new in body[field]:
        raise ModelError(f"`{new}` 不能用：为空或已存在")
    pattern = {"prop": CODE_NAME, "param": CODE_NAME, "state": STATE_ID}.get(member)
    if pattern and not pattern.match(new):
        raise ModelError(f"`{new}` 不能用：{'状态名' if member == 'state' else '名字'}只能用字母、数字、下划线"
                         f"{'和连字符' if member == 'state' else ''}，且不以数字开头")
    if member == "option" and (not re.fullmatch(r"[\w-]+", new)):
        raise ModelError(f"`{new}` 不能用：选项名只能用字母、数字、下划线和连字符")
    body[field] = _rekey(body[field], old, new)
    dotted_old, dotted_new = f"{eid}.{old}", f"{eid}.{new}"

    def each(kinds):
        for k in kinds:
            for b in (data.get(k) or {}).values():
                if isinstance(b, dict):
                    yield k, b

    if member == "prop":
        for f in ("key", "owner", "tenant"):
            if body.get(f) == old:
                body[f] = new
            elif isinstance(body.get(f), list):
                body[f] = [new if x == old else x for x in body[f]]
        for k, b in each(KINDS):
            for fname, f in fields_of(k).items():
                if f["type"] in ("on", "props", "prop") and fname in b:
                    v = b[fname]
                    b[fname] = [dotted_new if x == dotted_old else x for x in v] if isinstance(v, list) else \
                        (dotted_new if v == dotted_old else v)
        for _, m in each(["machine"]):
            if m.get("object") == eid and m.get("field") == old:
                m["field"] = new
        for _, ln in each(["link"]):
            if ln.get("via") == old and eid in (ln.get("from"), ln.get("to")):
                ln["via"] = new
    elif member == "param":
        if body.get("idempotent_by") == old:
            body["idempotent_by"] = new
    elif member == "state":
        for f in ("initial", "terminal"):
            if isinstance(body.get(f), list):
                body[f] = [new if s == old else s for s in body[f]]
            elif body.get(f) == old:
                body[f] = new
        for tr in body.get("transitions") or []:
            if not isinstance(tr, dict):
                continue
            if isinstance(tr.get("from"), list):
                tr["from"] = [new if s == old else s for s in tr["from"]]
            elif tr.get("from") == old:
                tr["from"] = new
            if tr.get("to") == old:
                tr["to"] = new
        for k, b in each(KINDS):
            for fname, f in fields_of(k).items():
                if f["type"] == "state" and b.get(fname) == dotted_old:
                    b[fname] = dotted_new
                elif f["type"] == "stateset" and fname in b:
                    v = b[fname]
                    b[fname] = [dotted_new if x == dotted_old else x for x in v] if isinstance(v, list) else \
                        (dotted_new if v == dotted_old else v)
        for _, a in each(["action"]):
            for tr in a.get("triggers") or []:
                if isinstance(tr, dict) and tr.get("enters") == dotted_old:
                    tr["enters"] = dotted_new
    elif member == "option":
        if body.get("chosen") == old:
            body["chosen"] = new
    for entry in data.get("log") or []:      # the member written as `Order.paid_at`
        _map_affected(entry, lambda x: dotted_new if x == dotted_old else x)
    return data


def strip_references(data, kind, eid, prop=None):
    """Delete element `kind.eid` (or, with `prop`, the property `prop` of object `eid`) and every reference to it,
    so that the result has no new 错误. Pure: works on a copy. Returns (new_data, changes), changes being
    [{"where": "action.pay", "field": "writes", "change": "去掉 Order.paid_at"}]. `prop` may also be a parameter of
    an action (clears the `idempotent_by` that names it).
    What cannot exist without it goes too (an action that acts only on a deleted object, a machine whose object
    is gone, a trigger that waits on a deleted constant, an example of a deleted rule); each is in the changes."""
    data = copy.deepcopy(data)
    changes, touched, gone_ids = [], set(), set()
    if not isinstance(data.get(kind), dict) or eid not in data[kind]:
        raise ModelError(f"没有 {kind}.{eid}")
    member_field = {"object": "props", "action": "params"}.get(kind)
    if prop is not None and (member_field is None or not isinstance(data[kind][eid].get(member_field), dict)
                             or prop not in data[kind][eid][member_field]):
        raise ModelError(f"{kind}.{eid} 没有{'参数' if kind == 'action' else '属性'} {prop}")
    before = {(f["code"], f["where"]) for f in validate(Model(copy.deepcopy(data))) if f["level"] == "错误"}
    dims_before = {k: v[0] for k, v in Model(copy.deepcopy(data)).dimension_status().items()}

    def note(where, field, text):
        c = {"where": where, "field": field, "change": text}
        if c not in changes:
            changes.append(c)

    queue, done = [(kind, eid, prop, False)], set()

    def apply(k, e, p, cascade):
        also = "连带" if cascade else ""
        if p is None:
            module_paths = as_list(data[k][e].get("paths")) if k == "module" else []
            del data[k][e]
            gone_ids.add(e)
            note(f"{k}.{e}", "", f"{also}删除{KINDS[k]['label']} {e}")
            dead_ref = {e}
            dead_dotted = lambda x: x == e or (k in ("object", "machine") and x.startswith(e + "."))
            for did, d in (data.get("dependency") or {}).items():     # a port that only lived in this module
                ports = as_list(d.get("port")) if isinstance(d, dict) else []
                lost = [x for x in ports if any(path_match(x, mp) or path_match(mp, x) for mp in module_paths)]
                if lost:
                    rest = [x for x in ports if x not in lost]
                    if rest:
                        d["port"] = rest
                    else:
                        del d["port"]
                    note(f"dependency.{did}", "port", "去掉 " + "、".join(lost))
        elif k == "action":
            body = data[k][e]
            del body["params"][p]
            note(f"{k}.{e}", "params", f"{also}删除参数 {e}.{p}")
            dead_ref = set()
            dead_dotted = lambda x: False
            if body.get("idempotent_by") == p:
                del body["idempotent_by"]
                note(f"{k}.{e}", "idempotent_by", f"去掉 {p}")
        else:
            body = data[k][e]
            del body["props"][p]
            note(f"{k}.{e}", "props", f"{also}删除属性 {e}.{p}")
            dead_ref = set()
            dead_dotted = lambda x: x == f"{e}.{p}"
            key = body.get("key")
            keys = key if isinstance(key, list) else [key]
            if p in keys:
                rest = [x for x in keys if x != p]
                if rest:
                    body["key"] = rest if isinstance(key, list) else rest[0]
                    note(f"{k}.{e}", "key", f"去掉 {p}")
                else:
                    queue.append((k, e, None, True))
            for f in ("owner", "tenant"):
                if body.get(f) == p:
                    del body[f]
                    note(f"{k}.{e}", f, f"去掉 {p}")
            if not body["props"]:
                queue.append((k, e, None, True))
            for mid, m in (data.get("machine") or {}).items():
                if isinstance(m, dict) and m.get("object") == e and m.get("field") == p:
                    queue.append(("machine", mid, None, True))
            for lid, ln in (data.get("link") or {}).items():
                if isinstance(ln, dict) and ln.get("via") == p and e in (ln.get("from"), ln.get("to")):
                    del ln["via"]
                    note(f"link.{lid}", "via", f"去掉 {e}.{p}")

        def dead(x, dotted):
            return isinstance(x, str) and (dead_dotted(x) if dotted else x in dead_ref)

        for bk in list(KINDS):
            table = data.get(bk)
            if not isinstance(table, dict):
                continue
            fields = fields_of(bk)
            for bid, b in list(table.items()):
                if not isinstance(b, dict):
                    continue
                where = f"{bk}.{bid}"
                for fname, f in fields.items():
                    if fname not in b:
                        continue
                    v, t = b[fname], f["type"]
                    if t == "anchors" and not (k in ("object", "value") and p is None and fname == "enforced_by"):
                        continue        # enforced_by may name a deleted object / value by id; other anchors are paths
                    if t in ("ref", "refs", "any", "exposes", "on", "props", "prop", "state", "stateset", "anchors"):
                        dotted = t in ("on", "props", "prop", "state", "stateset")
                        items = as_list(v)
                        gone = [x for x in items if dead(x, dotted)]
                        if not gone:
                            continue
                        rest = [x for x in items if not dead(x, dotted)]
                        note(where, fname, "去掉 " + "、".join(map(str, gone)))
                        touched.add((bk, bid))
                        if rest:
                            b[fname] = rest if isinstance(v, list) else rest[0]
                        elif f["req"] and fname in EMPTY_OK:
                            b[fname] = []
                        else:
                            del b[fname]
                            if f["req"]:
                                queue.append((bk, bid, None, True))
                    elif t == "typed" and isinstance(v, dict) and p is None:
                        for pn, spec in list(v.items()):
                            te = spec.get("type") if isinstance(spec, dict) else spec
                            if isinstance(te, str) and parse_type(te)[0] in dead_ref:
                                if bk == "object":
                                    queue.append((bk, bid, pn, True))
                                else:
                                    del v[pn]
                                    note(where, fname, f"去掉参数 {pn}（类型 {te}）")
                                    if b.get("idempotent_by") == pn:
                                        del b["idempotent_by"]
                                        note(where, "idempotent_by", f"去掉 {pn}")
                    elif t == "transitions" and isinstance(v, list) and p is None:
                        keep = [tr for tr in v if not (isinstance(tr, dict) and tr.get("by") in dead_ref)]
                        for tr in v:
                            if tr not in keep:
                                note(where, fname, f"去掉迁移 {'、'.join(map(str, as_list(tr.get('from'))))} → {tr.get('to')}"
                                                   f"（由 {tr.get('by')} 触发）")
                        if len(keep) != len(v):
                            b[fname] = keep
                            if not keep:
                                queue.append((bk, bid, None, True))
                    elif t == "triggers" and isinstance(v, list) and p is None:
                        keep = []
                        for tr in v:
                            if not isinstance(tr, dict):
                                keep.append(tr)
                                continue
                            cause = tr.get("done") if "done" in tr else tr.get("every") if "every" in tr else tr.get("enters")
                            if isinstance(cause, str) and (cause in dead_ref or ("enters" in tr and dead_dotted(cause))):
                                note(where, fname, f"去掉触发 {cause}")
                                continue
                            if tr.get("after") in dead_ref:
                                note(where, fname, f"去掉触发里的等待 {tr['after']}")
                                tr = {x: y for x, y in tr.items() if x != "after"}
                            keep.append(tr)
                        if keep != v:
                            if keep:
                                b[fname] = keep
                            else:
                                del b[fname]
                                note(where, fname, "没有自动触发了")

    def tidy_conditions():
        """A state condition needs a `when` and something to hold; a rule needs something to constrain."""
        for rk, rid in sorted(touched):
            r = (data.get(rk) or {}).get(rid)
            if rk != "rule" or not isinstance(r, dict):
                continue
            when, held = as_list(r.get("when")), as_list(r.get("present")) + as_list(r.get("absent"))
            if not when and held:
                for f in ("present", "absent"):
                    r.pop(f, None)
                note(f"rule.{rid}", "present", "状态条件没有 when 了，去掉 present / absent")
            elif when and not held:
                del r["when"]
                note(f"rule.{rid}", "when", "状态条件没有 present / absent 了，去掉 when")

    for _ in range(40):
        while queue:
            k, e, p, cascade = queue.pop(0)
            if (k, e, p) in done or e not in (data.get(k) or {}):
                continue
            done.add((k, e, p))
            apply(k, e, p, cascade)
        tidy_conditions()
        # anything else that can no longer stand without what is gone (a rejection with no rule to reject by, an
        # example of a deleted rule): found by checking, then deleted with its own references
        for f in validate(Model(copy.deepcopy(data))):
            if f["level"] != "错误" or (f["code"], f["where"]) in before or f["code"].startswith("C1 "):
                continue
            parts = f["where"].split(".")
            for i in range(len(parts), 0, -1):
                k2, e2 = parts[0], ".".join(parts[1:i])
                if k2 in KINDS and e2 in (data.get(k2) or {}) and (k2, e2, None) not in done:
                    queue.append((k2, e2, None, True))
                    break
        if not queue:
            break
    for k in KINDS:
        if isinstance(data.get(k), dict) and not data[k]:
            del data[k]
    for kd, dv in list((data.get("dimensions") or {}).items()):
        if not isinstance(dv, dict) or not isinstance(dv.get("pending"), list):
            continue
        rest = [q for q in dv["pending"] if q not in gone_ids]
        if len(rest) == len(dv["pending"]):
            continue
        note(f"dimensions.{kd}", "pending", "去掉 " + "、".join(q for q in dv["pending"] if q in gone_ids))
        if rest:
            dv["pending"] = rest
        else:
            del dv["pending"]
            if not dv:
                del data["dimensions"][kd]
            note(f"dimensions.{kd}", "", f"{kd} 不再有待决问题，需要重新说明状态")
    if isinstance(data.get("dimensions"), dict) and not data["dimensions"]:
        del data["dimensions"]
    for i, entry in enumerate(data.get("log") or []):
        if isinstance(entry, dict) and isinstance(entry.get("affected"), list):
            gone = [x for x in entry["affected"] if isinstance(x, str) and (
                x in gone_ids or x.partition(".")[0] in gone_ids or x == f"{eid}.{prop}")]
            if gone:
                entry["affected"] = [x for x in entry["affected"] if x not in gone]
                note(f"log[{i}]", "affected", "去掉 " + "、".join(gone))
    for kd, st in Model(copy.deepcopy(data)).dimension_status().items():   # a dimension that lost its last carrier
        if st[0] == "缺失" and dims_before.get(kd) not in (None, "缺失"):
            note(f"dimensions.{kd}", "", f"{kd} {DIM_NAME[kd]} 没有元素了，需要声明不适用（na）或待决（pending）")
    return data, changes


def metamodel_json():
    """The metamodel as plain data, for tools (the studio builds its forms from it)."""
    return {
        "version": METAMODEL,
        "kinds": {k: {**{x: v[x] for x in ("label", "group", "dims", "id", "pair", "doc", "required")},
                      "fields": v["fields"], "envelope": {"def": fields_of(k)["def"]}} for k, v in KINDS.items()},
        "envelope": ENVELOPE, "header": HEADER,
        "dimensions": [list(d) for d in DIMENSIONS], "dim_carriers": DIM_CARRIERS,
        "na_allowed": sorted(NA_ALLOWED, key=natural_key), "base_types": list(BASE_TYPES),
        "sources": list(SOURCES), "source_label": SOURCE_LABEL,
        "lifecycle": {k: (list(v) if isinstance(v, tuple) else v) for k, v in LIFECYCLE_FIELDS.items()},
        "prop_fields": ["type", "def", "unique", "immutable", "pii", "derived"],
        "file_order": FILE_ORDER, "groups": list(GROUP_TITLE), "group_title": GROUP_TITLE,
        "members": {f"{k}.{m}": f for (k, m), f in MEMBERS.items()},
    }


def param_id(name):
    """PAYMENT_WINDOW_MS, paymentWindowSeconds -> PaymentWindow: the constant's words, without a sub-minute unit."""
    words = re.findall(r"[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+", name)
    while len(words) > 1 and words[-1].lower() in ("ms", "msec", "millis", "milliseconds", "s", "sec", "secs", "seconds"):
        words.pop()
    return "".join(w[:1].upper() + w[1:].lower() for w in words) or name


def fmt_duration(seconds):
    for unit, n in (("w", 604800), ("d", 86400), ("h", 3600), ("m", 60), ("s", 1)):
        if seconds >= n and abs(seconds / n - round(seconds / n)) < 1e-9:
            return f"{round(seconds / n)}{unit}"
    return f"{round(seconds * 1000)}ms"


def draft(inv):
    """A kernel skeleton from inventory.json: only facts read from code, every one marked source = code.
    It is deliberately incomplete; `validate` lists what is missing, and that list is the work to do."""
    files = inv.get("files", {})
    cand = {f["path"] for f in inv.get("kernel_candidates", [])}
    modules, mod_id = {}, {}
    for m in inv.get("modules", []):
        name = m["module"]
        mid = re.sub(r"[^\w-]", "_", name.rstrip("/").split("/")[-1] or "root") or "root"
        base = mid
        i = 2
        while mid in mod_id.values():
            mid = f"{base}_{i}"
            i += 1
        mod_id[name] = mid
    for m in inv.get("modules", []):
        name, mid = m["module"], mod_id[m["module"]]
        mfiles = [r for r, f in files.items() if f.get("module") == name and f.get("category") in ("code", "schema")]
        is_kernel = name.rstrip("/").split("/")[-1].lower() in KERNEL_DIRS
        is_shared = mfiles and all(files[r].get("role_guess") == "shared" for r in mfiles)
        observed = sorted(mod_id[d] for d in m.get("depends_on", {}) if d in mod_id)
        # paths and observed imports are facts; the layer and the whitelist are judgments: inferred
        modules[mid] = {"kind": "kernel" if is_kernel else "shared" if is_shared else "branch",
                        "paths": [name.rstrip("/") + "/" if name not in ("", ".") else "./"],
                        "depends_on": observed, "source": "inferred",
                        "at": [f"{name}（{m.get('files', 0)} 个文件，{m.get('lines', 0)} 行；depends_on 是现状，不是设计）"]}
    objects, machines, values = {}, {}, {}
    taken = set(modules)
    kernel_mods = {name for name, mid in mod_id.items() if modules[mid]["kind"] == "kernel"}
    order = sorted(cand, key=lambda r: (files.get(r, {}).get("module") not in kernel_mods, r))
    for rel in order:
        f = files.get(rel, {})
        mid = mod_id.get(f.get("module"))
        for d in f.get("defs", []):
            name = d["name"]
            if name in taken or name in BASE_TYPES or not re.fullmatch(r"[A-Za-z_]\w*", name):
                continue
            vals = d.get("values") or []
            if len(vals) >= 2:
                if STATE_NAME.search(name):
                    machines[name] = {"states": {v: "" for v in vals}, "anchor": f"{rel}::{name}",
                                      "source": "code", "at": [f"{rel}:{d['line']}"]}
                else:
                    values[name] = {"base": "enum", "values": vals, "anchor": f"{rel}::{name}",
                                    "source": "code", "at": [f"{rel}:{d['line']}"]}
            elif d.get("kind") in TYPE_KINDS or d.get("kind") is None:
                obj = {"anchor": f"{rel}::{name}", "source": "code", "at": [f"{rel}:{d['line']}"]}
                if mid:
                    obj = {"module": mid, **obj}
                objects[name] = obj
            taken.add(name)
    # business parameters: named constants whose value code spells out (inventory.find_params). Whether each is
    # really a business decision, and its unit, is a judgment: source = inferred, for the human to confirm.
    for rel, f in sorted(files.items()):
        if f.get("category") != "code":
            continue
        for p in f.get("params", []):
            vid = param_id(p["name"])
            if vid in taken or len(values) >= 40:
                continue
            if p["kind"] == "seconds":
                base, const = "duration", fmt_duration(p["value"])
            else:
                v = p["value"]
                base, const = ("int", int(v)) if float(v).is_integer() else ("decimal", v)
            values[vid] = {"base": base, "const": const, "anchor": f"{rel}::{p['name']}", "source": "inferred",
                           "at": [f"{rel}:{p['line']}：{p['name']} = {p['expr']}（是不是业务参数、单位对不对，由人确认）"]}
            taken.add(vid)
    deps = {}
    for x in inv.get("external", []):
        did = re.sub(r"[^\w.-]", "_", x["package"].lstrip("@")).strip("_") or "dep"
        if did in taken:
            did += "_dep"
        deps[did] = {"packages": [x["package"]], "source": "code",
                     "at": [f"被 {x['files']} 个文件直接 import"]}
        taken.add(did)
    # forks the inventory found become questions for the human, never silent picks
    decisions = {}

    def ask(question, options, affects, at):
        qid = f"Q{len(decisions) + 1}"
        decisions[qid] = {"question": question, "options": options, "source": "code", "at": at[:4]}
        for a in affects:   # while a question is open, the elements it affects say so themselves
            for table in (objects, machines, values, deps, modules):
                if a in table and qid not in table[a].setdefault("pending", []):
                    table[a]["pending"].append(qid)

    defined = {**objects, **machines, **values}
    for d in inv.get("duplicate_names", []):
        if d["name"] in defined:
            home = anchor_path(defined[d["name"]]["anchor"])
            ask(f"`{d['name']}` 定义了不止一次（{'、'.join(d['files'][:4])}），它们是同一个概念吗？",
                {"A": f"同一个：只保留 {home} 里的定义，其余改为导入",
                 "B": "不同：给其余的改名，把它们作为不同的概念写进内核"}, [d["name"]], d["files"])
    for o in inv.get("enum_overlaps", []):
        a_name, b_name = o["a"].split(" ")[0], o["b"].split(" ")[0]
        ask(f"`{a_name}` 与 `{b_name}` 取值高度重叠，是同一套状态吗？",
            {"A": "同一套：只保留一个，删除另一个", "B": "不同：写清各自属于哪个对象，以及谁负责转换"},
            [a_name, b_name], [o["a"], o["b"]])
    for u in inv.get("undeclared_states", [])[:6]:
        ask(f"代码在比较或赋值一个没有声明的状态 `{u['value']}`，它存在吗？",
            {"A": "存在：加进对应的状态机，并定义进出它的迁移", "B": "不存在：删除这些分支"},
            [], u["uses"])
    doc = {"metamodel": METAMODEL,
           "kernel": {"name": os.path.basename(inv.get("root", "").rstrip("/")) or "project", "status": "draft"}}
    for kind, els in (("module", modules), ("value", values), ("object", objects), ("machine", machines),
                      ("dependency", deps), ("decision", decisions)):
        if els:
            doc[kind] = els
    intent_docs = [d if isinstance(d, str) else d.get("path", "") for d in inv.get("model_docs", [])[:4]]
    intent_docs = [p for p in intent_docs if p]
    docs_line = (f"先读意图文档（{'、'.join(intent_docs)}）补 kernel.purpose、kernel.non_goals 和 3–5 条核心场景（scenario），\n"
                 if intent_docs else
                 "先读仓库里的 README / PRD 补 kernel.purpose、kernel.non_goals 和 3–5 条核心场景（scenario），\n")
    head = ("内核草稿：由 kernel_model.py draft 从盘点结果生成，只含代码里已有的事实（source: code）。\n"
            + docs_line
            + "再做「意图对照」：把代码事实与文档初心对照（偏离初心 / 初心未落地列为头号诊断与待决问题）。\n"
            + "它故意不完整。改名为 kernel.yaml 后运行 `python3 kernel_model.py validate`（或打开 kernel_studio.py），\n"
            + "按报错逐条补全；补不出来的写成 decision（待决问题），不要编。字段含义见技能的 references/metamodel.md。")
    return to_yaml(doc, head=head)


# ================================================================ CLI


# ================================================================ several systems in one repo: the system map
#
# A repo with several systems has a map at its root: kernel.yaml with a top-level `systems` section (and nothing
# else but kernel / decision / log / check). Each system's own complete kernel lives in its `path`; every path in
# it is relative to that directory, so all the tools work on it with `--root <system dir>`.

MAP_SECTIONS = ("metamodel", "kernel", "systems", "decision", "log", "check")
SYSTEM_FIELDS = {
    "def": F("str", True, desc="一句话：这个系统管什么"),
    "path": F("str", True, desc="这个系统自己的内核（kernel.yaml）所在的目录，相对仓库根；各系统的目录不能互相包含，也不能是仓库根"),
    "owner": F("str", desc="负责的团队或人"),
    "exports": F("paths", desc="别的系统的代码可以直接 import 的路径（已发布的客户端、共享类型），必须在这个系统的 path 里；其余只能经契约调用"),
}
MAP_HEAD = ("系统地图：这个仓库里有几个系统，每个系统自己的内核在它的目录里（kernel.yaml）。\n"
            "地图只写 kernel、systems、decision、log、check，不写元素；系统之间的联系写在各系统内核的\n"
            "dependency.provided_by 和 contract.from 里。KERNEL.md 由它生成：{render}\n"
            "字段含义见技能的 references/metamodel.md 的“一个仓库多个系统”。")


def is_map(data):
    """Is this parsed kernel file a system map: a non-empty top-level `systems` table?"""
    return isinstance(data, dict) and isinstance(data.get("systems"), dict) and bool(data["systems"])


def split_xref(v):
    """'system.contract' -> (system, contract), or None when it is not written that way."""
    if isinstance(v, str) and XREF.match(v):
        s, _, c = v.partition(".")
        return s, c
    return None


def path_escapes(p):
    """Does a repo-relative path (or anchor) point out of its directory: absolute, or with a `..` segment?"""
    if not isinstance(p, str):
        return False
    raw = p.strip().replace("\\", "/").split("::", 1)[0]
    return raw.startswith("/") or ".." in raw.split("/")


def validate_map(M):
    """Findings for the map file itself: allowed sections, the systems table, decisions. No dimensions, no elements."""
    out, data = [], M.data
    if data.get("metamodel") != METAMODEL:
        out.append(find("错误", "M0 版本", "metamodel", f"需要 metamodel = {METAMODEL}"))
    for k in data:
        if k not in MAP_SECTIONS:
            out.append(find("错误", "M1 地图内容", k, f"系统地图里只写 {'、'.join(MAP_SECTIONS[1:])}，不写 `{k}`",
                            "元素写进各系统自己的内核；跨系统的联系写 dependency.provided_by 或 contract.from"))
    for k in ("kernel", "check"):
        if k in data and not isinstance(data[k], dict):
            out.append(find("错误", "M4 类型不符", k, f"`{k}` 应是表"))
    if "log" in data and not isinstance(data["log"], list):
        out.append(find("错误", "M4 类型不符", "log", "`log` 应是列表"))
    if isinstance(data.get("check"), dict):          # checker settings validated like a kernel
        validate_check_section(data["check"], out, check_ignore_escape=True)
    if isinstance(data.get("kernel"), dict):
        for fname, f in HEADER.items():
            if fname in M.kernel:
                check_value(f, M.kernel[fname], f"kernel.{fname}", out, fname)
            elif f["req"]:
                out.append(find("错误", "M3 缺必填字段", "kernel", f"kernel 下缺 `{fname}`（{f['desc'] or fname}）"))
        for fname in M.kernel:
            if fname not in HEADER:
                out.append(find("错误", "M2 未知字段", "kernel", f"kernel 下没有字段 `{fname}`；可用：{', '.join(HEADER)}"))
    elif "kernel" not in data:
        out.append(find("错误", "M3 缺必填字段", "kernel", "缺 `kernel`（name、purpose、status：地图的标题和一句话说明）"))
    # ---- systems
    for sid, b in data["systems"].items():
        where = f"systems.{sid}"
        if not isinstance(sid, str) or not SYSTEM_ID.match(sid):
            out.append(find("错误", "M6 编号格式", where, "系统编号应匹配 `[a-z][a-z0-9_-]*`（小写字母开头，不含点）"))
        if not isinstance(b, dict):
            out.append(find("错误", "M4 类型不符", where, "系统应是一张表 {def, path, owner, exports}"))
            continue
        for fname, v in b.items():
            if fname not in SYSTEM_FIELDS:
                out.append(find("错误", "M2 未知字段", where, f"系统没有字段 `{fname}`；可用：{', '.join(SYSTEM_FIELDS)}"))
                continue
            nv = check_value(SYSTEM_FIELDS[fname], v, where, out, fname)
            if nv is not None and fname in ("path", "exports"):
                for p in as_list(nv):
                    if path_escapes(p):
                        out.append(find("错误", "M4 类型不符", where, f"`{fname}` 应是仓库内的相对路径：{p}"))
        for fname, f in SYSTEM_FIELDS.items():
            if f["req"] and fname not in b:
                out.append(find("错误", "M3 缺必填字段", where, f"缺 `{fname}`（{f['desc']}）"))
    # ---- decisions: the same shape as in a kernel; `affects` may also name systems
    table, known = data.get("decision"), set(data["systems"])
    if table is not None and not isinstance(table, dict):
        out.append(find("错误", "M4 类型不符", "decision", "`decision` 应写成 decision.<编号> 表"))
        table = None
    qs = {q: b for q, b in (table or {}).items() if isinstance(b, dict)}
    fields = fields_of("decision")
    for qid, b in (table or {}).items():
        where = f"decision.{qid}"
        if not isinstance(b, dict):
            out.append(find("错误", "M4 类型不符", where, "元素应是一张表"))
            continue
        if not re.fullmatch(KINDS["decision"]["id"], str(qid)):
            out.append(find("错误", "M6 编号格式", where, f"决定的编号应匹配 `{KINDS['decision']['id']}`", "Q1……"))
        if qid in known:
            out.append(find("错误", "M7 编号重复", where, f"`{qid}` 已经是系统编号"))
        for fname, v in b.items():
            if fname not in fields:
                out.append(find("错误", "M2 未知字段", where, f"决定没有字段 `{fname}`；可用：{', '.join(fields)}"))
            else:
                check_value(fields[fname], v, where, out, fname)
        for fname in KINDS["decision"]["required"]:
            if b.get(fname) in (None, "", {}, []):
                out.append(find("错误", "M3 缺必填字段", where, f"缺 `{fname}`"))
        for x in as_list(b.get("affects")):
            if isinstance(x, str) and x not in known and x not in qs:
                out.append(find("错误", "M8 引用悬空", where, f"`affects` 引用了不存在的系统或决定 `{x}`"))
        for x in as_list(b.get("pending")):
            if isinstance(x, str) and x not in qs:
                out.append(find("错误", "M8 引用悬空", where, f"`pending` 引用了不存在的决定 `{x}`"))
        opts = b.get("options") if isinstance(b.get("options"), dict) else {}
        if b.get("chosen") and opts and b["chosen"] not in opts:
            out.append(find("错误", "M5 取值越界", where, f"chosen = {b['chosen']!r} 不是选项之一（{', '.join(opts)}）"))
        if opts and len(opts) < 2:
            out.append(find("错误", "M3 缺必填字段", where, "决定至少要有两个选项"))
        if not b.get("chosen"):
            out.append(find("提示", "C15 待决", where, str(b.get("question", ""))))
        elif not b.get("why"):
            out.append(find("提示", "C16 缺理由", where, f"{qid} 选了 {b['chosen']}，但没写理由"))
    return out


class SystemMap:
    """A repo with several systems: the map at its root (`data`, read from `src`) and each system's own kernel."""

    def __init__(self, root, data, src=SPEC_FILE):
        self.root, self.data, self.src = os.path.abspath(root), data, src
        self._kernels, self._models, self._findings = {}, {}, {}
        self._map_model = None
        self.systems = {}
        raw = data.get("systems") if isinstance(data, dict) and isinstance(data.get("systems"), dict) else {}
        for sid, b in raw.items():
            b = b if isinstance(b, dict) else {}
            p = norm_path(b.get("path")).rstrip("/") if isinstance(b.get("path"), str) else ""
            self.systems[str(sid)] = {
                "path": "" if p == "." else p,
                "def": b["def"] if isinstance(b.get("def"), str) else "",
                "owner": b["owner"] if isinstance(b.get("owner"), str) else "",
                "exports": [norm_path(x) for x in as_list(b.get("exports")) if isinstance(x, str) and norm_path(x)],
            }

    def map_model(self):
        """The map file as a Model (its decisions, log, header)."""
        if self._map_model is None:
            self._map_model = Model(self.data, self.src)
        return self._map_model

    def _bad_path(self, sid):
        p = self.systems[sid]["path"]
        return not p or path_escapes(p)

    def kernel_root(self, sid):
        p = self.systems[sid]["path"]
        return os.path.join(self.root, *p.split("/")) if p else self.root

    def kernel(self, sid):
        """(data, src, error) of a system's kernel: src is relative to the system dir; error is None or text."""
        if sid not in self._kernels:
            res = (None, None, "路径不合法")
            if not self._bad_path(sid):
                try:
                    data, src, legacy = read_spec(self.kernel_root(sid))
                    if legacy:
                        raise ModelError(f"{src} 是旧格式的检查规格（没有 metamodel = {METAMODEL}），不是按元模型填写的内核")
                    if is_map(data):
                        raise ModelError(f"{src} 又是一张系统地图：系统的内核不能再套地图")
                    res = (data, src, None)
                except ModelError as e:
                    res = (None, None, str(e))
                except OSError as e:
                    res = (None, None, str(e))
            self._kernels[sid] = res
        return self._kernels[sid]

    def model(self, sid):
        if sid not in self._models:
            data, src, err = self.kernel(sid)
            self._models[sid] = Model(data, src) if err is None else None
        return self._models[sid]

    def system_of(self, rel):
        """A repo-relative path -> (owning system id or None, the path relative to that system's dir)."""
        rel = norm_path(rel)
        best = None
        for sid, s in self.systems.items():
            if s["path"] and path_matches(rel, s["path"]) and (best is None or len(s["path"]) > len(self.systems[best]["path"])):
                best = sid
        if best is None:
            return None, rel
        return best, rel[len(self.systems[best]["path"]):].lstrip("/")

    def kernel_paths(self):
        """Human-owned paths (repo-relative): the map and its view, and per system its kernel file, its view and
        everything its own kernel_paths() names."""
        out = [self.src, VIEW_FILE]
        for sid, s in self.systems.items():
            if self._bad_path(sid):
                continue
            pre = s["path"] + "/"
            _data, src, _err = self.kernel(sid)
            if src is None:
                found = [f for f in SPEC_FILES if os.path.isfile(os.path.join(self.kernel_root(sid), f))]
                src = found[0] if len(found) == 1 else None
            out += [pre + src] if src else []
            out.append(pre + VIEW_FILE)
            try:
                m = self.model(sid)
                kpaths = m.kernel_paths() if m else []
            except Exception:
                kpaths = []
            for p in kpaths:
                if not p:
                    continue
                out.append((pre if pre else ".") if p == "." else pre + p)
        seen, res = set(), []
        for p in out:
            if p not in seen:
                seen.add(p)
                res.append(p)
        return res

    def acceptance_test_only_paths(self):
        """Repo-relative acceptance dirs that overlap non-kernel modules (only test files inside them are locked)."""
        out = []
        for sid, s in self.systems.items():
            if self._bad_path(sid):
                continue
            pre = s["path"] + "/" if s["path"] else ""
            try:
                m = self.model(sid)
                paths = m.acceptance_test_only_paths() if m else []
            except Exception:
                paths = []
            for p in paths:
                if not p:
                    continue
                out.append((pre if pre else ".") if p == "." else pre + p)
        seen, res = set(), []
        for p in out:
            if p not in seen:
                seen.add(p)
                res.append(p)
        return res

    def links(self):
        """Every cross-system reference written in a sub-kernel:
        [{"system": consumer, "via": "dependency.x" | "contract.y", "kind": "call" | "event", "ref": "sys.contract"}]"""
        out = []
        for sid in self.systems:
            m = self.model(sid)
            if m is None:
                continue
            for did, d in m.of["dependency"].items():
                if d.get("provided_by"):
                    out.append({"system": sid, "via": f"dependency.{did}", "kind": "call", "ref": d["provided_by"]})
            for cid, c in m.of["contract"].items():
                if c.get("from"):
                    out.append({"system": sid, "via": f"contract.{cid}", "kind": "event", "ref": c["from"]})
        return out

    def edges(self):
        """Who depends on whom: call = consumer -> provider (a dependency's `provided_by`); event = provider ->
        consumer (an inbound event contract's `from`). [{"from", "to", "kind", "contract", "via"}]"""
        out = []
        for ln in self.links():
            x = split_xref(ln["ref"])
            if not x or x[0] not in self.systems or x[0] == ln["system"]:
                continue
            a, b = (ln["system"], x[0]) if ln["kind"] == "call" else (x[0], ln["system"])
            out.append({"from": a, "to": b, "kind": ln["kind"], "contract": x[1], "via": ln["via"]})
        return out

    def findings(self, sid):
        """The system's own validate() findings ([] when its kernel cannot be read: the map says so with S3)."""
        if sid not in self._findings:
            m = self.model(sid)
            self._findings[sid] = validate(m) if m is not None else []
        return self._findings[sid]

    def counts(self, sid):
        m = self.model(sid)
        fs = self.findings(sid)
        n = {s: sum(1 for f in fs if f["level"] == s) for s in ("错误", "缺口", "提示")}
        if m is None:
            n["错误"] = 1            # a kernel that cannot be read counts as one 错误 (S1 / S3 say which)
        n["elements"] = sum(len(v) for v in m.of.values()) if m else 0
        return n

    def validate(self):
        """Every finding of the map: the map file's own (M rules, decisions: validate_map) and the S rules."""
        return validate_map(self.map_model()) + self.validate_rules()

    def validate_rules(self):
        """The S rules only (findings in validate()'s shape); `systems` names the systems a finding concerns."""
        out = []
        sysd = self.systems
        for sid, s in sysd.items():
            where = f"systems.{sid}"
            if not s["path"]:
                out.append(find("错误", "S2 路径重叠", where, "系统的路径不能是仓库根：根上放的是地图",
                                "把系统的内核放进一个子目录，path 写那个目录"))
            elif path_escapes(s["path"]):
                out.append(find("错误", "S1 路径缺失", where, f"路径 {s['path']} 不在仓库内"))
            elif not os.path.isdir(self.kernel_root(sid)):
                out.append(find("错误", "S1 路径缺失", where, f"路径 {s['path']} 不存在",
                                "改正 path，或者先把这个系统的目录建出来"))
            else:
                try:
                    has = bool(spec_candidates(self.kernel_root(sid)))
                except ModelError as e:
                    out.append(find("错误", "S3 内核无法解析", where, str(e)))
                    continue
                if not has:
                    out.append(find("错误", "S1 路径缺失", where, f"{s['path']} 里没有内核文件（{SPEC_FILE}）",
                                    f"在 {s['path']}/ 里按 assets/kernel.template.yaml 写这个系统的内核，或运行 kernel_studio.py --root {s['path']}"))
                elif self.kernel(sid)[2]:
                    out.append(find("错误", "S3 内核无法解析", where, self.kernel(sid)[2], f"修好 {s['path']}/ 里的内核文件"))
        ids = [sid for sid in sysd if sysd[sid]["path"] and not path_escapes(sysd[sid]["path"])]
        for i, a in enumerate(ids):
            for b in ids[i + 1:]:
                pa, pb = sysd[a]["path"], sysd[b]["path"]
                if path_matches(pa, pb) or path_matches(pb, pa):
                    out.append(dict(find("错误", "S2 路径重叠", f"systems.{a}", f"系统 {a}（{pa}）和 {b}（{pb}）的路径一个在另一个里面",
                                         "各系统的目录要互不包含：每个文件只能属于一个系统"), systems=[a, b]))
        for ln in self.links():
            sid, ref = ln["system"], ln["ref"]
            x = split_xref(ref)
            if not x:
                continue
            where, (psid, cid) = f"{sid}:{ln['via']}", x
            field = "provided_by" if ln["kind"] == "call" else "from"
            if psid not in sysd:
                out.append(find("错误", "S4 引用悬空", where, f"`{field}: {ref}` 指向未知系统 `{psid}`",
                                f"在地图的 systems 里登记 {psid}，或改成已有的系统：{', '.join(sysd)}"))
                continue
            if psid == sid:
                out.append(find("错误", "S9 自引用", where, f"`{field}: {ref}` 指向自己的系统：同一个系统里直接用自己的契约",
                                f"去掉 {field}，直接引用本系统的契约；真要拆开，把它们分成两个系统"))
                continue
            pm = self.model(psid)
            if pm is None:
                continue
            c = pm.of["contract"].get(cid)
            if c is None:
                have = ", ".join(pm.of["contract"]) or "（没有契约）"
                out.append(find("错误", "S4 引用悬空", where, f"系统 {psid} 没有契约 `{cid}`（`{field}: {ref}`）",
                                f"{psid} 现有的契约：{have}；对方还没写，就先在 {psid} 的内核里加上"))
                continue
            kind, direction = c.get("kind"), c.get("direction", "out")
            if ln["kind"] == "call":
                if kind == "db":
                    out.append(find("错误", "S5 契约不能这样用", where, f"{ref} 是 db 契约：db 意味着共享数据，系统之间不能共用一个数据库",
                                    "合并成一个系统，或者由一方拥有数据、另一方走它的接口契约（http、rpc……）"))
                elif kind == "event":
                    out.append(find("错误", "S5 契约不能这样用", where, f"{ref} 是事件契约：事件不能被调用，只能被订阅",
                                    f"调用它的接口契约（kind 为 http、rpc）；要接收 {psid} 发的事件，另写一条 kind: event、direction: in、from: {ref} 的契约"))
                elif direction == "in":
                    out.append(find("错误", "S5 契约不能这样用", where, f"{ref} 是入站契约（direction = in）：{psid} 自己在接收，不对外提供",
                                    f"改用 {psid} 对外提供的契约"))
            elif kind != "event" or direction == "in":
                out.append(find("错误", "S5 契约不能这样用", where, f"`from` 应指向对方发出的事件（kind = event、direction = out），{ref} 不是",
                                f"改成 {psid} 里发出这条事件的出站事件契约"))
            if c.get("compat") == "internal":
                out.append(find("提示", "S10 内部契约", where, f"{ref} 的兼容策略是 internal（仅内部）：别的系统依赖它，{psid} 改它时没人知会",
                                f"在 {psid} 里把 compat 改成 additive、versioned 或 frozen"))
        for sid in sysd:                                            # S6: a sub-kernel stays inside its own dir
            m = self.model(sid)
            if m is None:
                continue
            for kind, els in m.of.items():
                fields = fields_of(kind)
                for eid, b in els.items():
                    for fname, f in fields.items():
                        if f["type"] in ("anchor", "anchors", "paths") and fname in b:
                            for p in as_list(b[fname]):
                                if path_escapes(p):
                                    out.append(find("错误", "S6 路径越界", f"{sid}:{kind}.{eid}", f"`{fname}` 里的 {p} 跑出了系统目录 {sysd[sid]['path']}/",
                                                    "系统内核里的路径都相对系统自己的目录；要用别的系统的东西，走它的契约"))
            for fname, v in list(m.kernel.items()) + [(f"check.{k}", v) for k, v in m.check.items() if k == "ignore"]:
                if fname in ("guard", "acceptance", "check.ignore"):
                    for p in as_list(v):
                        if path_escapes(p):
                            out.append(find("错误", "S6 路径越界", f"{sid}:{fname}", f"{p} 跑出了系统目录 {sysd[sid]['path']}/",
                                            "系统内核里的路径都相对系统自己的目录"))
        graph = {}
        for e in self.edges():
            if e["kind"] == "call":
                graph.setdefault(e["from"], set()).add(e["to"])
                graph.setdefault(e["to"], set())
        for comp in cycles(graph):
            out.append(dict(find("提示", "S7 同步调用成环", f"systems.{comp[0]}", f"系统 {'、'.join(comp)} 之间的同步调用成环（经 provided_by）：一个慢或挂了，其余跟着卡住",
                                 "把环上的一条改成事件（订阅方写 direction: in 和 from），或者把这几个系统合并"), systems=list(comp)))
        for sid, s in sysd.items():
            for p in s["exports"]:
                if path_escapes(p) or (s["path"] and not path_matches(p, s["path"])):
                    out.append(find("错误", "S8 导出越界", f"systems.{sid}", f"exports 里的 {p} 不在系统自己的路径 {s['path']}/ 里",
                                    "exports 只能写本系统目录里的路径：别的系统的代码可以直接 import 它们"))
        return out


def load_map(root, spec_path=None):
    """The SystemMap at `root`, or None when its kernel file is not a system map (or there is none)."""
    try:
        data, src, _legacy = read_spec(root, spec_path)
    except ModelError:
        return None
    return SystemMap(root, data, src) if is_map(data) else None


def render_map(SM):
    """The map's KERNEL.md: systems, how they connect, the contracts between them, findings, decisions, log."""
    K = SM.data.get("kernel") if isinstance(SM.data.get("kernel"), dict) else {}
    MM = SM.map_model()
    L, a = [], None
    a = L.append
    sf = SM.validate_rules()
    a(f"# 系统地图：{K.get('name', '')}")
    a("")
    a(f"> **由 `{SM.src}` 生成（内核元模型 v{METAMODEL} · 系统地图），不要手改。** 改地图就改 `{SM.src}`，再运行 `{RENDER_CMD}`。")
    if K.get("purpose"):
        a(f"> **{K.get('purpose')}**")
    if as_list(K.get("non_goals")):
        a(f"> **刻意不做：** {'；'.join(str(x) for x in as_list(K.get('non_goals')))}")
    a("> **怎么读：** 先读这一页，再读你要改的那个系统目录里的 KERNEL.md；系统之间只经下面的契约来往，不直接引用对方的代码（exports 除外）。")
    a("")
    a("## 1. 系统")
    a("")
    rows = []
    for sid, s in SM.systems.items():
        n = SM.counts(sid)
        rows.append((f"`{sid}`", s["def"], code(s["path"] + "/" if s["path"] else ""), s["owner"] or "—",
                     "、".join(f"`{x}`" for x in s["exports"]) or "—", n["elements"], n["错误"], n["缺口"], n["提示"]))
    L += table(["系统", "管什么", "目录", "负责", "exports", "元素", "错误", "缺口", "提示"], rows)
    a("## 2. 系统之间")
    a("")
    edges = SM.edges()
    if edges:
        ids = {sid: f"n{i}" for i, sid in enumerate(SM.systems)}
        q = lambda s: '"' + str(s).replace('"', "#quot;") + '"'
        a("实线：同步调用（调用方 → 提供方，标契约）；虚线：事件（发出方 → 订阅方）。")
        a("")
        a("```mermaid")
        a("flowchart LR")
        for sid, s in SM.systems.items():
            a(f"  {ids[sid]}[{q(sid)}]")
        seen = set()
        for e in edges:
            key = (e["from"], e["to"], e["kind"], e["contract"])
            if key in seen:
                continue
            seen.add(key)
            a(f"  {ids[e['from']]} {'-->' if e['kind'] == 'call' else '-.->'}|{q(e['contract'])}| {ids[e['to']]}")
        a("```")
    else:
        a("_（系统之间还没有联系：没有 dependency.provided_by，也没有 contract.from）_")
    a("")
    a("## 3. 跨系统的契约")
    a("")
    by = {}
    for e in edges:
        p, c = (e["to"], e["contract"]) if e["kind"] == "call" else (e["from"], e["contract"])
        user = e["from"] if e["kind"] == "call" else e["to"]
        by.setdefault((p, c), []).append(f"{user}（{'调用' if e['kind'] == 'call' else '订阅'}）")
    rows = []
    for (p, c), users in by.items():
        ct = (SM.model(p).of["contract"].get(c) if SM.model(p) else None) or {}
        rows.append((f"`{p}`", f"`{c}`", ct.get("kind", "—"), ct.get("compat", "—"), "、".join(dict.fromkeys(users))))
    L += table(["提供方", "契约", "形式", "兼容", "使用方"], rows)
    a("## 4. 地图的发现")
    a("")
    rows = [(f["level"], f["code"], f["where"], f["message"]) for f in sf]
    L += table(["级别", "规则", "位置", "说明"], rows)
    a("## 5. 决定")
    a("")
    rows = []
    for qid in sorted(MM.open_decisions(), key=natural_key):
        qd = MM.get("decision", qid)
        opts = qd.get("options") if isinstance(qd.get("options"), dict) else {}
        rows.append((qid, qd.get("question", ""), " · ".join(f"{k} {v}" for k, v in opts.items()), ", ".join(as_list(qd.get("affects"))) or "—"))
    a("### 待决问题")
    a("")
    L += table(["编号", "问题", "选项与后果", "影响"], rows)
    done = [(qid, qd.get("question", ""), f"{qd['chosen']}：{(qd.get('options') or {}).get(qd['chosen'], '')}", qd.get("why") or "—",
             ", ".join(as_list(qd.get("affects"))) or "—", qd.get("date") or "—")
            for qid, qd in sorted(MM.of["decision"].items(), key=lambda kv: natural_key(kv[0])) if qd.get("chosen")]
    if done:
        a("### 已做的决定")
        a("")
        L += table(["编号", "问题", "选择", "理由", "影响", "日期"], done)
    a("## 6. 变更记录")
    a("")
    log = [e for e in MM.log if isinstance(e, dict)]
    rows = [(e.get("date", ""), e.get("change", ""), e.get("why", ""), ", ".join(as_list(e.get("affected")))) for e in log[-20:]]
    L += table(["日期", "改了什么", "为什么", "受影响"], rows)
    return "\n".join(L).rstrip() + "\n"


def render_findings(fs, src, title="内核模型"):
    order = ["错误", "缺口", "提示"]
    counts = {s: sum(1 for f in fs if f["level"] == s) for s in order}
    head = title + "：" + ("合法" if not counts["错误"] else "不合法") + "（" + \
        " · ".join(f"{s} {n}" for s, n in counts.items() if n) + "）" if fs else f"{title}：合法、完整（无发现）"
    L = [head, f"来源：{src}", ""]
    titles = {"错误": "错误（模型本身不合法：先修这些）", "缺口": "缺口（模型不完整：只有人能补）", "提示": "提示"}
    for s in order:
        group = [f for f in fs if f["level"] == s]
        if not group:
            continue
        L.append(titles[s])
        for f in group:
            L.append(f"  [{f['code']}] {f['where']}  {f['message']}")
            if f["fix"]:
                L.append(f"      修法：{f['fix']}")
        L.append("")
    return "\n".join(L).rstrip() + "\n"


def run_map(args, root, src, model):
    """validate / render on a system map: the map's own findings, then each system's."""
    SM = SystemMap(root, model.data, src)
    only = getattr(args, "system", None)
    if only and only not in SM.systems:
        sys.stderr.write(f"地图里没有系统 `{only}`；有：{', '.join(SM.systems)}\n")
        return 3
    sids = [only] if only else list(SM.systems)
    top = SM.validate()
    if only:     # the map's findings that name this system
        top = [f for f in top if f["where"] in (f"systems.{only}", f"{only}") or f["where"].startswith(f"{only}:")
               or only in f.get("systems", ())]
    errs = lambda fs: [f for f in fs if f["level"] == "错误"]
    if args.cmd == "validate":
        rows = {sid: SM.findings(sid) for sid in sids}
        bad = bool(errs(top)) or any(errs(rows[sid]) for sid in sids)
        if args.json:
            print(json.dumps({"valid": not bad, "spec": src, "findings": top,
                              "systems": {sid: {"path": SM.systems[sid]["path"], "counts": SM.counts(sid), "findings": rows[sid]}
                                          for sid in sids}}, ensure_ascii=False, indent=1))
            return 1 if bad else 0
        print(render_findings(top, src, "系统地图"), end="")
        print("系统：")
        for sid in sids:
            n = SM.counts(sid)
            print(f"  {sid}  {SM.systems[sid]['path']}/  元素 {n['elements']} · 错误 {n['错误']} · 缺口 {n['缺口']} · 提示 {n['提示']}")
        print()
        for sid in sids:
            data, ssrc, err = SM.kernel(sid)
            print(f"═══ {sid}（{SM.systems[sid]['path']}/）═══")
            print(f"无法读取内核：{err}\n" if err else render_findings(rows[sid], ssrc), end="")
            print()
        return 1 if bad else 0
    bad = errs(top) + [f for sid in sids for f in errs(SM.findings(sid))]
    if bad:
        sys.stderr.write(render_findings(bad, src, "系统地图"))
        sys.stderr.write("地图或系统的内核不合法，先修正错误再生成视图（validate 看每个系统）。\n")
        return 1
    want = "compact" if getattr(args, "compact", False) else "full" if getattr(args, "full", False) else None
    views = {}
    for sid in sids:     # --compact / --full apply to each system's view; the map itself has one form
        m = SM.model(sid)
        if args.write and want and want != m.view_mode():
            sys.stderr.write(f"--{want} 与系统 {sid} 的 check.view（{m.view_mode()}）不一致：KERNEL.md 只有一种写法，检查器也按它核对。\n"
                             f"要改写法，先在 {SM.systems[sid]['path']}/ 的内核 check 里写 `view: {want}`；只想看另一种，去掉 --write。\n")
            return 1
        views[sid] = render(m, compact=(want == "compact")) if want else render_view(m)
    if not args.write:
        print(views[only] if only else render_map(SM), end="")
        return 0
    if not only:
        with open(os.path.join(root, os.path.dirname(src), VIEW_FILE), "w", encoding="utf-8") as f:
            f.write(render_map(SM))
        print(f"已写入 {VIEW_FILE}")
    for sid in sids:
        target = os.path.join(SM.kernel_root(sid), VIEW_FILE)
        with open(target, "w", encoding="utf-8") as f:
            f.write(views[sid])
        print(f"已写入 {os.path.relpath(target, root)}")
    return 0


def find_root(start):
    d = os.path.abspath(start)
    while True:
        if any(os.path.isfile(os.path.join(d, f)) for f in SPEC_FILES) or os.path.isdir(os.path.join(d, ".git")):
            return d
        parent = os.path.dirname(d)
        if parent == d:
            return os.path.abspath(start)
        d = parent


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("validate", "render", "format"):
        p = sub.add_parser(name)
        p.add_argument("--root")
        p.add_argument("--spec")
        if name in ("validate", "render"):
            p.add_argument("--system", help="系统地图：只处理这个系统")
        if name == "validate":
            p.add_argument("--json", action="store_true")
        else:
            p.add_argument("--write", action="store_true", help=f"写入（render 写 {VIEW_FILE}，format 重写内核文件）")
        if name == "render":
            p.add_argument("--compact", action="store_true", help="只打印紧凑版（去掉来源列、重复的术语、流程图、变更记录）；"
                                                                  "写入（--write）时按 check.view，不一致会报错")
            p.add_argument("--full", action="store_true", help="只打印完整版；写入（--write）时按 check.view，不一致会报错")
        if name == "format":
            p.add_argument("--check", action="store_true", help="只检查：不是规范格式（注释不计）时退出码为 1")
    p = sub.add_parser("convert")
    p.add_argument("--root")
    p = sub.add_parser("schema")
    p.add_argument("--json", action="store_true")
    p = sub.add_parser("draft")
    p.add_argument("--inventory", required=True)
    p.add_argument("--out")
    args = ap.parse_args()

    if args.cmd == "schema":
        print(json.dumps(json_schema(), ensure_ascii=False, indent=1) if args.json else metamodel_markdown())
        return 0
    if args.cmd == "draft":
        with open(args.inventory, encoding="utf-8") as f:
            text = draft(json.load(f))
        if args.out:
            if os.path.exists(args.out):
                sys.exit(f"{args.out} 已存在，不覆盖")
            with open(args.out, "w", encoding="utf-8") as f:
                f.write(text)
        else:
            print(text)
        return 0

    root = os.path.abspath(args.root) if args.root else find_root(os.getcwd())
    if args.cmd == "convert":
        src, dst = os.path.join(root, "kernel.toml"), os.path.join(root, SPEC_FILE)
        if not os.path.isfile(src):
            sys.stderr.write("没有 kernel.toml，无需转换\n")
            return 3
        if os.path.exists(dst):
            sys.stderr.write(f"{SPEC_FILE} 已存在，不覆盖\n")
            return 3
        bin_dir = os.path.join(root, ".kernel-map", "bin")
        if os.path.isdir(bin_dir) and not os.path.isfile(os.path.join(bin_dir, "kernel_yaml.py")):
            sys.stderr.write("这个项目装的检查脚本（.kernel-map/bin/）是旧版，读不了 kernel.yaml：转换后钩子和 CI 会报规格错误。\n"
                             "先更新它们：python3 <技能>/scripts/install_loop.py --root <仓库> --agents auto，再运行 convert。\n")
            return 3
        with open(src, encoding="utf-8") as f:
            data = parse_spec_text(f.read(), src)
        write_spec(dst, data)
        if kernel_yaml.load(open(dst, encoding="utf-8").read()) != canonical(data):
            os.remove(dst)
            sys.stderr.write("转换结果与原文件不一致，已放弃（请报告这个问题）\n")
            return 1
        os.remove(src)
        print(f"已把 kernel.toml 转成 {SPEC_FILE}，并删除了 kernel.toml（注释没有带过去；要留的理由写进 why）")
        view = os.path.join(root, VIEW_FILE)
        if os.path.isfile(view):   # the view names its source file: regenerate it, or it reads as stale
            model = Model(data, SPEC_FILE)
            if any(f["level"] == "错误" for f in validate(model)):
                print(f"模型有错误，{VIEW_FILE} 没有重新生成；修好后运行 render --write")
            else:
                with open(view, "w", encoding="utf-8") as f:
                    f.write(render_view(Model(parse_spec_text(open(dst, encoding="utf-8").read(), dst), SPEC_FILE)))
                print(f"已重新生成 {VIEW_FILE}")
        return 0
    spec = os.path.abspath(args.spec) if args.spec else None
    try:
        model, legacy, src = load(root, spec)
    except ModelError as e:
        sys.stderr.write(f"{e}\n")
        return 3
    if args.cmd == "format" and model is not None:
        target = os.path.join(root, src)
        text = dump_spec(model.data, target)
        if args.check:
            with open(target, encoding="utf-8") as f:
                diff = layout_diff(f.read(), text)
            if diff:
                no, cur, want = diff
                print(f"{src} 不是规范格式：从第 {no} 行起不同\n"
                      f"  现在：{cur if cur is not None else '（文件已结束）'}\n"
                      f"  规范：{want if want is not None else '（应在这里结束）'}\n"
                      "运行 format --write 按规范格式重写（注释不保留，要留的理由写进 why）")
                return 1
            print(f"{src} 已是规范格式（注释不计）")
            return 0
        if args.write:
            write_spec(target, model.data)
            print(f"已按规范格式重写 {src}")
        else:
            print(text, end="")
        return 0
    if model is None:
        sys.stderr.write(f"{src} 是旧格式的检查规格（没有 metamodel = {METAMODEL}），不是按元模型填写的内核。\n")
        return 3
    if is_map(model.data) and args.cmd in ("validate", "render"):
        return run_map(args, root, src, model)
    if getattr(args, "system", None):
        sys.stderr.write("--system 只用于系统地图（根 kernel.yaml 有 systems）\n")
        return 3
    if args.cmd == "validate":
        fs = validate(model)
        if args.json:
            print(json.dumps({"valid": not any(f["level"] == "错误" for f in fs), "spec": src, "findings": fs},
                             ensure_ascii=False, indent=1))
        else:
            print(render_findings(fs, src), end="")
        return 1 if any(f["level"] == "错误" for f in fs) else 0
    fs = [f for f in validate(model) if f["level"] == "错误"]
    if fs:
        sys.stderr.write(render_findings(fs, src))
        sys.stderr.write("模型不合法，先修正错误再生成视图。\n")
        return 1
    want = "compact" if getattr(args, "compact", False) else "full" if getattr(args, "full", False) else None
    if args.write and want and want != model.view_mode():
        sys.stderr.write(f"--{want} 与 check.view（{model.view_mode()}）不一致：KERNEL.md 只有一种写法，检查器也按它核对。\n"
                         f"要改写法，先在 {src} 的 check 里写 `view: {want}`；只想看另一种，去掉 --write。\n")
        return 1
    text = render(model, compact=(want == "compact")) if want else render_view(model)
    if args.write:
        target = os.path.join(os.path.dirname(os.path.join(root, src)), VIEW_FILE)
        with open(target, "w", encoding="utf-8") as f:
            f.write(text)
        print(f"已写入 {os.path.relpath(target, root)}")
    else:
        print(text, end="")
    return 0


if __name__ == "__main__":
    sys.exit(main())
