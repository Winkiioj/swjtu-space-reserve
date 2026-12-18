"""
图书馆楼层俯视图生成器
生成 6 层 × 5 区(A-E) = 30 张 PNG 俯视图 + 1 个坐标映射 JSON
每个区域：2行×3列 = 6 个自习座位，布局差异化
"""
import json
import math
import os
from PIL import Image, ImageDraw, ImageFont

# ============================================================
# 配置
# ============================================================
OUTPUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'miniprogram', 'images', 'floorplans')
W, H = 750, 500  # 图片尺寸

FLOORS = [1, 2, 3, 4, 5, 6]
AREAS = ['A', 'B', 'C', 'D', 'E']

# 颜色方案（模拟真实图书馆装修）
COLOR_WALL     = (90, 85, 80)     # 深灰褐色墙壁
COLOR_FLOOR    = (252, 248, 240)  # 暖白/米色地板
COLOR_DESK     = (210, 185, 155)  # 浅木色桌面
COLOR_DESK_BORDER = (170, 145, 115)  # 桌面边框
COLOR_CHAIR    = (190, 180, 170)  # 椅子
COLOR_BOOKSHELF = (140, 110, 80)  # 书架深木色
COLOR_WINDOW   = (180, 210, 230)  # 窗户淡蓝
COLOR_WINDOW_FRAME = (150, 160, 170)  # 窗框
COLOR_DOOR     = (160, 135, 105)  # 门
COLOR_DOOR_FRAME = (130, 110, 85)
COLOR_PLANT    = (120, 170, 100)  # 绿植
COLOR_TEXT     = (60, 55, 50)     # 文字
COLOR_TEXT_LIGHT = (130, 120, 110)  # 浅文字
COLOR_SHADOW   = (200, 195, 185)  # 阴影

# ============================================================
# 工具函数
# ============================================================

def pseudo_random(floor, area, offset=0):
    """基于楼层+区域的确定性伪随机数 (0~1)"""
    area_idx = AREAS.index(area)
    seed = (floor * 7 + area_idx * 13 + offset * 17) % 100
    # simple multiplicative hash
    val = (seed * 2654435761) & 0xFFFFFFFF
    return (val % 10000) / 10000.0


def try_load_font(size=14):
    """尝试加载中文字体"""
    font_paths = [
        "C:/Windows/Fonts/msyh.ttc",       # 微软雅黑
        "C:/Windows/Fonts/simhei.ttf",      # 黑体
        "C:/Windows/Fonts/simsun.ttc",      # 宋体
        "C:/Windows/Fonts/STKAITI.TTF",     # 楷体
    ]
    for fp in font_paths:
        if os.path.exists(fp):
            try:
                return ImageFont.truetype(fp, size)
            except Exception:
                continue
    return ImageFont.load_default()


# ============================================================
# 房间参数计算
# ============================================================
def calc_room_params(floor, area):
    """根据楼层+区域计算房间差异化参数"""
    r = lambda offset: pseudo_random(floor, area, offset)

    # 房间内边距 (墙壁内侧)
    margin_left   = 15 + int(r(0) * 10)
    margin_top    = 15 + int(r(1) * 10)
    margin_right  = 15 + int(r(2) * 10)
    margin_bottom = 15 + int(r(3) * 10)

    # 房间内部区域
    rx = margin_left
    ry = margin_top
    rw = W - margin_left - margin_right
    rh = H - margin_top - margin_bottom

    # 窗户参数 (顶部墙壁)
    num_windows = 1 if r(4) < 0.5 else 2
    window_params = []
    if num_windows == 1:
        ww = int(rw * (0.3 + r(5) * 0.25))  # 宽度 30%~55%
        wx = rx + int((rw - ww) / 2)
        window_params.append((wx, ww))
    else:
        gap = int(rw * 0.1)
        ww = int((rw - gap) / 2 * (0.6 + r(5) * 0.35))
        wx1 = rx + int(rw * 0.05)
        wx2 = rx + rw - int(rw * 0.05) - ww
        window_params.append((wx1, ww))
        window_params.append((wx2, ww))

    # 门参数 (底部墙壁)
    door_w = int(40 + r(6) * 25)  # 宽度 40-65
    door_x = rx + int(rw * (0.2 + r(7) * 0.55))  # 位置 20%~75%
    door_x = max(rx + 10, min(rx + rw - door_w - 10, door_x))

    # 书架参数 (左右墙壁)
    shelf_left_len  = int(rh * (0.3 + r(8) * 0.5))   # 30%~80% 高度
    shelf_right_len = int(rh * (0.3 + r(9) * 0.5))
    shelf_left_y  = ry + int(rh * 0.05)
    shelf_right_y = ry + int(rh * (0.15 + r(10) * 0.2))

    # 书桌布局 (2行×3列)
    desk_w = int(95 + r(11) * 35)   # 95-130
    desk_h = int(55 + r(12) * 25)   # 55-80
    row_gap = int(50 + r(13) * 45)  # 行间距 50-95
    col_gap = int(30 + r(14) * 35)  # 列间距 30-65

    # 计算书桌总宽度，确保居中
    total_desk_w = 3 * desk_w + 2 * col_gap
    total_desk_h = 2 * desk_h + row_gap

    start_x = rx + int((rw - total_desk_w) / 2)
    start_y = ry + int((rh - total_desk_h) / 2) + int(r(15) * 30 - 15)  # 微调垂直偏移

    # 确保不超出房间
    start_x = max(rx + 5, min(start_x, rx + rw - total_desk_w - 5))
    start_y = max(ry + 5, min(start_y, ry + rh - total_desk_h - 5))

    # 绿植位置
    has_plant_left  = r(16) < 0.3
    has_plant_right = r(17) < 0.3

    return {
        'room': (rx, ry, rw, rh),
        'windows': window_params,
        'door': (door_x, door_w),
        'shelf_left': (shelf_left_y, shelf_left_len),
        'shelf_right': (shelf_right_y, shelf_right_len),
        'desk_w': desk_w, 'desk_h': desk_h,
        'row_gap': row_gap, 'col_gap': col_gap,
        'start_x': start_x, 'start_y': start_y,
        'plant_left': has_plant_left,
        'plant_right': has_plant_right,
    }


def calc_seat_positions(params):
    """根据房间参数计算6个座位的像素坐标"""
    seats = []
    dw, dh = params['desk_w'], params['desk_h']
    sx, sy = params['start_x'], params['start_y']
    cg = params['col_gap']
    rg = params['row_gap']

    for row in range(2):
        for col in range(3):
            idx = row * 3 + col + 1  # 1-based
            x = sx + col * (dw + cg)
            y = sy + row * (dh + rg)
            seats.append({
                'col': col, 'row': row,
                'x': x, 'y': y,
                'w': dw, 'h': dh,
            })
    return seats


# ============================================================
# 绘图函数
# ============================================================
def draw_room(draw, params):
    """绘制房间结构"""
    rx, ry, rw, rh = params['room']
    ex = rx + rw  # 右边缘
    ey = ry + rh  # 下边缘

    # 地板背景
    draw.rectangle([rx, ry, ex, ey], fill=COLOR_FLOOR)

    # ---- 墙壁 (粗线条) ----
    wall_thick = 4
    # 左墙
    draw.rectangle([rx - wall_thick, ry - wall_thick, rx, ey + wall_thick], fill=COLOR_WALL)
    # 右墙
    draw.rectangle([ex, ry - wall_thick, ex + wall_thick, ey + wall_thick], fill=COLOR_WALL)
    # 上墙
    draw.rectangle([rx, ry - wall_thick, ex, ry], fill=COLOR_WALL)
    # 下墙
    draw.rectangle([rx, ey, ex, ey + wall_thick], fill=COLOR_WALL)

    # ---- 窗户 (上墙) ----
    win_h = 8
    for wx, ww in params['windows']:
        win_y = ry - wall_thick
        # 窗框
        draw.rectangle([wx, win_y - win_h, wx + ww, win_y], fill=COLOR_WINDOW_FRAME)
        # 玻璃
        draw.rectangle([wx + 2, win_y - win_h + 2, wx + ww - 2, win_y - 2], fill=COLOR_WINDOW)

    # ---- 门 (下墙) ----
    dx, dw = params['door']
    door_h = 10
    door_y = ey
    draw.rectangle([dx, door_y, dx + dw, door_y + door_h], fill=COLOR_DOOR_FRAME)
    draw.rectangle([dx + 3, door_y + 2, dx + dw - 3, door_y + door_h - 1], fill=COLOR_DOOR)

    # ---- 书架 (左右墙) ----
    shelf_w = 10
    _draw_bookshelf(draw, rx + 2, params['shelf_left'][0], shelf_w, params['shelf_left'][1])
    _draw_bookshelf(draw, ex - 2 - shelf_w, params['shelf_right'][0], shelf_w, params['shelf_right'][1])

    # ---- 绿植 ----
    if params['plant_left']:
        _draw_plant(draw, rx + 14, ry + rh - 55)
    if params['plant_right']:
        _draw_plant(draw, ex - 30, ry + 15)


def _draw_bookshelf(draw, bx, by, bw, bh):
    """绘制一个书架"""
    draw.rectangle([bx, by, bx + bw, by + bh], fill=COLOR_BOOKSHELF, outline=COLOR_WALL)
    # 横隔板
    step = max(8, bh // 5)
    for sy in range(by + step, by + bh, step):
        draw.line([bx + 2, sy, bx + bw - 2, sy], fill=(180, 155, 125), width=1)
    # 书本颜色斑点
    import random as _random
    rnd = _random.Random(int(bx * 100 + by))
    for _ in range(bh // 6):
        sx = bx + 2 + rnd.randint(0, bw - 6)
        sy = by + 2 + rnd.randint(0, bh - 5)
        c = rnd.choice([(200, 180, 160), (180, 140, 120), (160, 130, 110), (190, 160, 140)])
        draw.rectangle([sx, sy, sx + 3, sy + 3], fill=c)


def _draw_plant(draw, px, py):
    """绘制一个盆栽绿植"""
    # 花盆
    draw.ellipse([px, py + 12, px + 16, py + 22], fill=(140, 100, 70))
    # 叶子
    for angle, s in [(0, 1), (60, 0.7), (120, 0.7), (180, 0.6), (240, 0.7), (300, 0.7)]:
        rad = math.radians(angle)
        lx = px + 8 + int(math.cos(rad) * 8 * s)
        ly = py + 12 + int(math.sin(rad) * 8 * s)
        draw.ellipse([lx - 4, ly - 5, lx + 5, ly + 6], fill=COLOR_PLANT)
    draw.ellipse([px + 4, py + 4, px + 12, py + 13], fill=(100, 160, 80))


def draw_desk(draw, x, y, w, h, seat_id, font):
    """绘制一张书桌（俯视图）"""
    # 桌面阴影
    draw.rectangle([x + 3, y + 3, x + w + 3, y + h + 3], fill=COLOR_SHADOW)
    # 桌面主体
    draw.rectangle([x, y, x + w, y + h], fill=COLOR_DESK, outline=COLOR_DESK_BORDER, width=2)
    # 桌面纹理线（模拟木板拼缝）
    draw.line([x + w // 2, y + 3, x + w // 2, y + h - 3], fill=COLOR_DESK_BORDER, width=1)

    # 椅子（桌子下方，朝向桌子）
    chair_w = int(w * 0.35)
    chair_h = int(h * 0.4)
    ch_x = x + int((w - chair_w) / 2)
    ch_y = y + h + 2  # 紧贴桌子下边
    draw.rounded_rectangle(
        [ch_x, ch_y, ch_x + chair_w, ch_y + chair_h],
        radius=4, fill=COLOR_CHAIR, outline=COLOR_DESK_BORDER, width=1
    )

    # 座位编号 (桌面中央)
    # 尝试用大号字体画 seat_id 的后三位(数字部分)
    num_str = seat_id[-3:]  # e.g. "001"
    try:
        font_big = try_load_font(13)
    except Exception:
        font_big = font
    bbox = draw.textbbox((0, 0), num_str, font=font_big)
    tw, th = bbox[2] - bbox[0], bbox[3] - bbox[1]
    tx = x + (w - tw) // 2
    ty = y + (h - th) // 2
    draw.text((tx, ty), num_str, fill=COLOR_TEXT, font=font_big)


def draw_room_label(draw, area_belong, font_title):
    """绘制房间标签（左上角）"""
    label = f"{area_belong} 阅览区"
    draw.text((22, 22), label, fill=(100, 90, 80), font=font_title)


# ============================================================
# 主流程
# ============================================================
def generate_all():
    os.makedirs(OUTPUT_DIR, exist_ok=True)
    font_title = try_load_font(16)
    font_small = try_load_font(11)

    coordinate_map = {}

    for floor in FLOORS:
        for area in AREAS:
            area_belong = f"{floor}{area}"
            img = Image.new('RGB', (W, H), (255, 255, 255))
            draw = ImageDraw.Draw(img)

            # 计算差异化参数
            params = calc_room_params(floor, area)
            seats = calc_seat_positions(params)

            # 绘制房间
            draw_room(draw, params)
            draw_room_label(draw, area_belong, font_title)

            # 绘制书桌 + 记录坐标
            seat_coords = []
            for i, s in enumerate(seats):
                seat_id = f"{floor}{area}{i+1:03d}"
                draw_desk(draw, s['x'], s['y'], s['w'], s['h'], seat_id, font_small)
                seat_coords.append({
                    "id": seat_id,
                    "x": s['x'], "y": s['y'],
                    "w": s['w'], "h": s['h']
                })

            # 保存图片
            filename = f"floor_{area_belong}.png"
            filepath = os.path.join(OUTPUT_DIR, filename)
            img.save(filepath, 'PNG')
            print(f"[OK] {filename}")

            # 记录坐标映射
            coordinate_map[area_belong] = {
                "image": f"/images/floorplans/{filename}",
                "width": W,
                "height": H,
                "seats": seat_coords
            }

    # 输出坐标 JSON
    json_path = os.path.join(OUTPUT_DIR, 'floorplan_coords.json')
    with open(json_path, 'w', encoding='utf-8') as f:
        json.dump(coordinate_map, f, ensure_ascii=False, indent=2)
    print(f"\n[OK] 坐标映射: {json_path}")
    print(f"  共 {len(coordinate_map)} 个区域")


if __name__ == '__main__':
    generate_all()
