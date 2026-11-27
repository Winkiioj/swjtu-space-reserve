#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
gen-trial-workbook.py — 生成内部试用用的 Excel 工作簿

三个 sheet：
  1. 说明        —— 怎么用、任务清单
  2. 问题台账    —— 每人发现问题填一行（表头已按报告口径设计）
  3. 学号分配    —— 30 个可认领学号，填上姓名即可分发
  4. 每日汇总    —— 组织者每天一行

用法：
  python scripts/gen-trial-workbook.py
输出：
  docs/内部试用问题台账.xlsx
"""

import os
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.worksheet.datavalidation import DataValidation
from openpyxl.utils import get_column_letter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "docs", "内部试用问题台账.xlsx")

HEADER_FILL = PatternFill("solid", fgColor="1677FF")
HEADER_FONT = Font(color="FFFFFF", bold=True, size=11)
TITLE_FONT = Font(bold=True, size=13)
WRAP = Alignment(wrap_text=True, vertical="top")
THIN = Side(style="thin", color="D9D9D9")
BORDER = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)


def style_header(ws, row, cols):
    for c in range(1, cols + 1):
        cell = ws.cell(row=row, column=c)
        cell.fill = HEADER_FILL
        cell.font = HEADER_FONT
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        cell.border = BORDER


def set_widths(ws, widths):
    for i, w in enumerate(widths, start=1):
        ws.column_dimensions[get_column_letter(i)].width = w


def main():
    wb = Workbook()

    # ------------------------------------------------------------------
    # Sheet 1: 说明
    # ------------------------------------------------------------------
    ws = wb.active
    ws.title = "说明"
    set_widths(ws, [22, 90])
    ws["A1"] = "西南交大空间预约系统 · 内部试用问题台账"
    ws["A1"].font = TITLE_FONT
    ws["A2"] = "用途：记录真实使用中发现的问题。请每人发现问题就填一行，不要攒到最后。"
    ws["A2"].font = Font(italic=True, color="666666")

    rows = [
        ("试用周期", "连续 7–10 天（必须跨周，才能覆盖教室矩阵的本周/下周轮转）"),
        ("参与人数", "20–30 人"),
        ("使用版本", "体验版（不是开发者工具预览）"),
        ("学号分配", "见「学号分配」sheet，一人一个，绑定后即认领"),
        ("每天任务", "按下面 10 项挑 1–2 项做，第 4/5/6 项最重要"),
        ("", ""),
        ("任务 1", "绑定学号：先故意输错格式、再输不存在的学号，最后正确绑定"),
        ("任务 2", "座位：预约明天 3 个不同讲次的座位，再取消其中一个"),
        ("任务 3", "教室：申请一间教室，被拒后再换一间申请"),
        ("任务 4 ★", "抢同一个座位：约一名同学，同一分钟内抢同层同区域同一座位"),
        ("任务 5 ★", "抢同一教室时段：约两名同学，同一分钟内申请同一教室同一时段"),
        ("任务 6 ★", "连续爽约：申请并批准教室后故意不签到，连续 3 天，观察是否被限制"),
        ("任务 7", "弱网提交：开发者工具限速 3G 后提交申请，看是否重复提交"),
        ("任务 8", "中途退出：提交后立刻杀掉小程序再进，看状态是否正确"),
        ("任务 9", "边界输入：事由写满 100 字、人数填到上限"),
        ("任务 10", "跨零点：手机时间调到 23:59 做一次预约，第二天看状态"),
        ("", ""),
        ("严重度定义", "阻断=流程走不完；严重=数据错乱；一般=体验差；建议=优化想法"),
        ("填写要求", "一定要写「操作路径」和「实际结果」，能截图就截图（文件名 P001-1.png）"),
    ]
    r = 4
    for k, v in rows:
        ws.cell(row=r, column=1, value=k).font = Font(bold=True)
        ws.cell(row=r, column=2, value=v).alignment = WRAP
        r += 1

    # ------------------------------------------------------------------
    # Sheet 2: 问题台账
    # ------------------------------------------------------------------
    ws2 = wb.create_sheet("问题台账")
    headers = [
        "编号", "发现人", "时间", "严重度", "模块", "操作路径", "期望结果",
        "实际结果", "复现率", "设备/网络", "根因（开发组填）", "修复提交", "复测结果",
    ]
    set_widths(ws2, [8, 10, 16, 10, 12, 30, 26, 30, 10, 14, 22, 12, 12])
    for i, h in enumerate(headers, start=1):
        ws2.cell(row=1, column=i, value=h)
    style_header(ws2, 1, len(headers))
    ws2.freeze_panes = "A2"

    # 下拉选项
    dv_severity = DataValidation(type="list", formula1='"阻断,严重,一般,建议"', allow_blank=True)
    dv_module = DataValidation(
        type="list", formula1='"借教室,座位,通知,管理端,登录,其他"', allow_blank=True
    )
    dv_repro = DataValidation(type="list", formula1='"必现,偶现,一次"', allow_blank=True)
    for dv, col in ((dv_severity, "D"), (dv_module, "E"), (dv_repro, "I")):
        ws2.add_data_validation(dv)
        dv.add(f"{col}2:{col}200")

    for r in range(2, 61):
        ws2.cell(row=r, column=1, value=f"P{r-1:03d}")
        for c in range(1, len(headers) + 1):
            ws2.cell(row=r, column=c).border = BORDER
            ws2.cell(row=r, column=c).alignment = WRAP

    # ------------------------------------------------------------------
    # Sheet 3: 学号分配
    # ------------------------------------------------------------------
    ws3 = wb.create_sheet("学号分配")
    set_widths(ws3, [6, 16, 14, 22, 16, 16])
    head3 = ["#", "学号（绑定用）", "姓名", "微信昵称", "认领时间", "备注"]
    for i, h in enumerate(head3, start=1):
        ws3.cell(row=1, column=i, value=h)
    style_header(ws3, 1, len(head3))
    ws3.freeze_panes = "A2"
    for i in range(1, 31):
        r = i + 1
        ws3.cell(row=r, column=1, value=i)
        ws3.cell(row=r, column=2, value=f"202399{i:04d}")
        for c in range(1, len(head3) + 1):
            ws3.cell(row=r, column=c).border = BORDER

    # ------------------------------------------------------------------
    # Sheet 4: 每日汇总
    # ------------------------------------------------------------------
    ws4 = wb.create_sheet("每日汇总")
    head4 = ["日期", "任务项", "参与人数", "新增问题", "阻断", "严重", "一般", "建议", "当日已修", "备注"]
    set_widths(ws4, [12, 14, 10, 10, 8, 8, 8, 8, 10, 30])
    for i, h in enumerate(head4, start=1):
        ws4.cell(row=1, column=i, value=h)
    style_header(ws4, 1, len(head4))
    ws4.freeze_panes = "A2"
    for r in range(2, 16):
        for c in range(1, len(head4) + 1):
            ws4.cell(row=r, column=c).border = BORDER

    os.makedirs(os.path.dirname(OUT), exist_ok=True)
    wb.save(OUT)
    print(f"已生成：{OUT}")
    print(f"  sheet: 说明 / 问题台账 / 学号分配 / 每日汇总")


if __name__ == "__main__":
    main()
