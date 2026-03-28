---
description: 
---

这是一个会议纪要管理项目，核心功能包括：
- 创建/编辑会议纪要
- 保存和读取纪要文件
- 展示会议纪要列表

### 技术约束（必须100%遵守，违规则停止并提醒我）
- 保持现有文件结构不变（绝不新增 routes/、controllers/、services/ 等文件夹，也绝不拆分现有大文件结构）
- 不引入新的依赖库（除非我明确同意）
- 所有数据操作（保存、读取、SQLite 操作等）必须加上完整的 try/catch 错误处理，并给用户清晰的错误提示

### 当前状态
- 项目存在功能性 bug，正在修复阶段
- 修复时优先保证保存/读取功能正常，其次再处理其他功能

结合 architecture_analysis.md.resolved 中的警告：
- ActiveMeeting.tsx（54KB）和 MeetingSummaryDetail.tsx（31KB）虽然很大，但只能在现有文件内优化逻辑、增加 try/catch、抽取小函数（不能拆成新文件）。
- server.ts 只能在现有文件内重构代码，不能拆分。