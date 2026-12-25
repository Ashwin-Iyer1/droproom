"""
Selected 24-avatar club crowd roster (12 women, 12 men, including 2 club security/staff)
from Microsoft Rocketbox (MIT License), plus per-avatar texture & clothing-mask tuning.
"""

AVATAR_ROSTER = [
    # --- Women (11 clubbers + 1 staff) ---
    {'id': 'f_party_01', 'group': 'Adults',      'name': 'Female_Party_01',    'sex': 'f', 'role': 'crowd'},
    {'id': 'f_party_02', 'group': 'Adults',      'name': 'Female_Party_02',    'sex': 'f', 'role': 'crowd'},
    {'id': 'f_adult_01', 'group': 'Adults',      'name': 'Female_Adult_01',    'sex': 'f', 'role': 'crowd'},
    {'id': 'f_adult_02', 'group': 'Adults',      'name': 'Female_Adult_02',    'sex': 'f', 'role': 'crowd'},
    {'id': 'f_adult_03', 'group': 'Adults',      'name': 'Female_Adult_03',    'sex': 'f', 'role': 'crowd'},
    {'id': 'f_adult_04', 'group': 'Adults',      'name': 'Female_Adult_04',    'sex': 'f', 'role': 'crowd'},
    {'id': 'f_adult_07', 'group': 'Adults',      'name': 'Female_Adult_07',    'sex': 'f', 'role': 'crowd'},
    {'id': 'f_adult_08', 'group': 'Adults',      'name': 'Female_Adult_08',    'sex': 'f', 'role': 'crowd'},
    {'id': 'f_adult_11', 'group': 'Adults',      'name': 'Female_Adult_11',    'sex': 'f', 'role': 'crowd'},
    {'id': 'f_adult_12', 'group': 'Adults',      'name': 'Female_Adult_12',    'sex': 'f', 'role': 'crowd'},
    {'id': 'f_adult_13', 'group': 'Adults',      'name': 'Female_Adult_13',    'sex': 'f', 'role': 'crowd'},
    {'id': 'f_staff_01', 'group': 'Professions', 'name': 'Security_Female_01', 'sex': 'f', 'role': 'staff'},

    # --- Men (11 clubbers + 1 staff) ---
    {'id': 'm_adult_01', 'group': 'Adults',      'name': 'Male_Adult_01',      'sex': 'm', 'role': 'crowd'},
    {'id': 'm_adult_04', 'group': 'Adults',      'name': 'Male_Adult_04',      'sex': 'm', 'role': 'crowd'},
    {'id': 'm_adult_06', 'group': 'Adults',      'name': 'Male_Adult_06',      'sex': 'm', 'role': 'crowd'},
    {'id': 'm_adult_07', 'group': 'Adults',      'name': 'Male_Adult_07',      'sex': 'm', 'role': 'crowd'},
    {'id': 'm_adult_08', 'group': 'Adults',      'name': 'Male_Adult_08',      'sex': 'm', 'role': 'crowd'},
    {'id': 'm_adult_09', 'group': 'Adults',      'name': 'Male_Adult_09',      'sex': 'm', 'role': 'crowd'},
    {'id': 'm_adult_10', 'group': 'Adults',      'name': 'Male_Adult_10',      'sex': 'm', 'role': 'crowd'},
    {'id': 'm_adult_12', 'group': 'Adults',      'name': 'Male_Adult_12',      'sex': 'm', 'role': 'crowd'},
    {'id': 'm_adult_16', 'group': 'Adults',      'name': 'Male_Adult_16',      'sex': 'm', 'role': 'crowd'},
    {'id': 'm_adult_17', 'group': 'Adults',      'name': 'Male_Adult_17',      'sex': 'm', 'role': 'crowd'},
    {'id': 'm_adult_18', 'group': 'Adults',      'name': 'Male_Adult_18',      'sex': 'm', 'role': 'crowd'},
    {'id': 'm_staff_01', 'group': 'Professions', 'name': 'Security_Male_01',   'sex': 'm', 'role': 'staff'},
]

# Per-avatar texture exposure / clothing-mask tuning (refined by visual inspection of contact sheets)
#   covered_body   long sleeves and long trousers, no bare skin on the body texture (leather and red cloth look like skin otherwise)
#   no_hair_below  a hat is painted into the head texture below this v
#   no_hair        cap over the hair, nothing to shade as hair
AVATAR_TUNING = {
    # the pink straps on the sleeves look like skin and are islands of their own
    'f_adult_01': {'include_uv_boxes': [(0.424, 0.834, 0.574, 0.862)]},
    'f_adult_04': {'covered_body': True},
    'm_adult_10': {'covered_body': True},
    'm_adult_18': {'covered_body': True, 'no_hair': True},
    'm_adult_17': {'no_hair': True},
    'f_staff_01': {'no_recolor': True},  # Keep club security/staff uniform dark
    'm_staff_01': {'no_recolor': True, 'no_hair_below': 0.62},  # Keep club security uniform dark
}
