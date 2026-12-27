<!-- kernel-map:start -->
## 系统地图（必读）

@[KERNEL](KERNEL.md)

- 本仓库有多个系统：根目录的 `kernel.yaml` 是系统地图，`KERNEL.md` 是从它生成的视图。先读根目录 `KERNEL.md`；改哪个系统，就再完整读那个系统目录下的 `KERNEL.md`（如果上一行没有展开成地图的内容，也先完整读一遍）。
- 每个系统目录里有一份完整的内核（`kernel.yaml`），路径相对于该系统目录。用编号说话：对象、动作、状态机用名字，规则 `I1`、例子 `E1`、问题 `Q1`；代码要和每个元素的锚点配对。
- 系统之间只通过契约交互：调用别的系统写 `provided_by`，接收别的系统的事件写 `from`。不要直接 import 别的系统目录里的文件，除非那条路径在对方的 `exports` 里。
- 地图和每个系统的内核（`kernel.yaml`、`KERNEL.md`、内核模块、验收测试）都只能由人修改；人用 `python3 .kernel-map/bin/kernel_studio.py` 在网页里查看和编辑。需要改时，停下来提议，等人决定。
- 改完代码后在仓库根目录运行 `python3 .kernel-map/bin/check_alignment.py`，直到它报告“对齐”。“违规”由你修；“内核缺口”和“需人审”交给人。
- 不要为了通过检查而修改内核文件、删除测试、放宽类型或吞掉异常。
<!-- kernel-map:end -->
