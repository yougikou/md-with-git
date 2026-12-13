---
title: YAML 更新履历示例
description: 在文档头部使用 YAML 声明版本记录。
author: Git MD Viewer
tags:
  - Markdown
  - Frontmatter
updates:
  - version: 1.2.0
    date: 2026-12-14
    summary: 改善本地 Git 履历加载
    changes:
      - 限制单次扫描的提交数量。
      - 显示履历是否因扫描上限而不完整。
  - version: 1.1.0
    date: 2026-11-30
    summary: 支持可调整宽度的表格。
    breaking: false
---

# YAML 更新履历示例

文档开头的 `updates` 列表会渲染为更新履历表格；其他简单的 YAML 字段可以在可折叠的文档信息面板中查看。
