"""生成 Voice.winmd：JS 靠它认识识别组件。做法与 direct/native/metadata.py 相同，等价的 IDL：
  namespace Voice { runtimeclass Engine { Engine();
    String Send(String command, String argument); void Feed(UInt8[] data); } }
实现在 component.cpp。
"""
import struct
import sys
import uuid
from pathlib import Path

def pack(fmt,*args):
    return struct.pack('<'+fmt,*args)
def pad(data,alignment=4):
    return bytes(data)+bytes(-len(data)%alignment)
strings=bytearray(b'\0')
blobs=bytearray(b'\0')
tables={}
def text(s):
    i=len(strings)
    strings.extend(s.encode()+b'\0')
    return i
def blob(b):
    assert len(b)<128
    i=len(blobs)
    blobs.extend(bytes([len(b)])+b)
    return i
def row(table,fmt,*values):
    tables.setdefault(table,[]).append(pack(fmt,*values))

row(0,'5H',0,text('Voice.winmd'),1,0,0)
row(32,'I4HI3H',0x8004,1,0,0,0,0x200,0,text('Voice'),0)
row(35,'4HI4H',4,0,0,0,0,blob(bytes.fromhex('b77a5c561934e089')),text('mscorlib'),0,0)
row(35,'4HI4H',255,255,255,255,0x200,0,text('Windows'),0,0)
row(1,'3H',6,text('Object'),text('System'))
attrs=['Guid','Version','Default','Activatable']
for a in attrs:
    row(1,'3H',10,text(a+'Attribute'),text('Windows.Foundation.Metadata'))

ns=text('Voice')
row(2,'I5H',0,text('<Module>'),0,0,1,1)
row(2,'I5H',0x40a1,text('IEngine'),ns,0,1,1)
row(2,'I5H',0x4101,text('Engine'),ns,5,1,3)
row(9,'HH',3,2<<2)
ctor=text('.ctor')
send=(text('Send'),blob(bytes([0x20,2,14,14,14])))
feed=(text('Feed'),blob(bytes([0x20,1,1,0x1d,5])))
# 方法 1-2 属于 IEngine，3-5 属于 Engine；最后一列是第一个参数的行号
row(6,'I5H',0,0,0x5c6,*send,1)
row(6,'I5H',0,0,0x5c6,*feed,3)
row(6,'I5H',0,3,0x1886,ctor,blob(bytes([0x20,0,1])),4)
row(6,'I5H',0,3,0x1e6,*send,4)
row(6,'I5H',0,3,0x1e6,*feed,6)
for _ in range(2):
    for i,n in [(1,'command'),(2,'argument'),(1,'data')]:
        row(8,'3H',1,i,text(n))
row(25,'3H',3,4<<1,1<<1)
row(25,'3H',3,5<<1,2<<1)
for i,args in enumerate([[9,7,7]+[5]*8,[9],[],[9]],2):
    row(10,'3H',(i<<3)+1,ctor,blob(bytes([0x20,len(args),1]+args)))
def attribute(parent,kind,parameters=b''):
    row(12,'3H',parent,((attrs.index(kind)+1)<<3)+3,blob(b'\1\0'+parameters+b'\0\0'))
version=pack('I',65536)
attribute((1<<5)+5,'Default')
attribute((2<<5)+3,'Guid',uuid.UUID('5b0a3c0e-6d0b-4e0c-9a41-2f6a5e0c7731').bytes_le)
attribute((2<<5)+3,'Version',version)
attribute((3<<5)+3,'Version',version)
attribute((3<<5)+3,'Activatable',version)
valid=sum(1<<i for i in tables)
rows=pack('I4BQQ',0,2,0,0,1,valid,(1<<9)|(1<<12)|(1<<25))
rows+=b''.join(pack('I',len(tables[i])) for i in sorted(tables))
rows+=b''.join(b''.join(tables[i]) for i in sorted(tables))
streams={'#~':rows,'#Strings':strings,'#US':b'\0','#GUID':uuid.UUID('3c1f8a52-70de-4b64-8d0f-5e2b9a6c1147').bytes_le,'#Blob':blobs}
ver=pad(b'WindowsRuntime 1.4\0')
root=pack('4sHHII',b'BSJB',1,1,0,len(ver))+ver+pack('HH',0,len(streams))
names={k:pad(k.encode()+b'\0') for k in streams}
offset=len(root)+sum(8+len(k) for k in names.values())
data=b''
for k,v in streams.items():
    root+=pack('II',offset+len(data),len(pad(v)))+names[k]
    data+=pad(v)
meta=root+data
section=pack('IHH4I',72,2,5,0x2000+72,len(meta),1,0)+bytes(48)+meta
image=bytearray(512)
image[:2]=b'MZ'
struct.pack_into('<I',image,60,128)
struct.pack_into('<4sHHIIIHH',image,128,b'PE\0\0',0x14c,1,0,0,0,224,0x2102)
n=len(pad(section,512))
struct.pack_into('<HBB9I6H4I2H6I',image,152,0x10b,14,0,n,0,0,0,8192,0,0x400000,8192,512,
                 4,0,0,0,4,0,0,16384,512,0,3,0x8540,1048576,4096,1048576,4096,0,16)
struct.pack_into('<II',image,152+96+14*8,8192,72)
struct.pack_into('<8s6I2HI',image,376,b'.text',len(section),8192,n,512,0,0,0,0,0x60000020)
Path(sys.argv[1]).write_bytes(image+pad(section,512))
