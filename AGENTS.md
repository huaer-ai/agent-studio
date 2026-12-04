<!-- kernel-map:start -->
## 系统内核（必读）

@[KERNEL](KERNEL.md)

- 本项目的系统模型是 `kernel.yaml`（按内核元模型填写的数据；旧项目可能是 `kernel.toml`），`KERNEL.md` 是从它生成的视图。如果上一行没有展开成 `KERNEL.md` 的内容，动手前先完整读一遍它。
- 用编号说话：对象、动作、状态机用名字（`Order`、`pay`），规则 `I1`、例子 `E1`、问题 `Q1`。代码要和每个元素的锚点配对：锚点写着 `path::Symbol` 的，就在那里、用那个名字实现。
- 内核（`kernel.yaml`、`KERNEL.md`、kind = kernel 的模块、验收测试；契约文件只有在它不落进非内核模块的路径、或写了 `locked: true` 时）只能由人修改；人用 `python3 .kernel-map/bin/kernel_studio.py` 在网页里查看和编辑它。需要改时，停下来提议，等人决定。
- 改完代码后运行 `python3 .kernel-map/bin/check_alignment.py`，直到它报告“对齐”。“违规”由你修；“内核缺口”和“需人审”交给人。
- 不要为了通过检查而修改内核文件、删除测试、放宽类型或吞掉异常。
<!-- kernel-map:end -->
